package cn.starlive.nativeapp.data

import io.socket.client.IO
import io.socket.client.Socket
import org.json.JSONObject
import java.net.URI

/**
 * Socket.IO 房间事件（服务端是 socket.io v4）。
 * 只负责实时弹幕、在线人数、房间状态和踢出通知；发弹幕仍然走 REST。
 */
class RoomSocket(
    private val serverUrl: String,
    private val token: String?,
    private val roomId: String,
    private val viewerUserId: String?,
    private val onConnected: () -> Unit,
    private val onDanmaku: (Danmaku) -> Unit,
    private val onGift: (GiftEvent) -> Unit,
    private val onRedpacketMessage: (Danmaku) -> Unit,
    private val onLotteryMessage: (Danmaku) -> Unit,
    private val onPresence: (viewerCount: Int) -> Unit,
    private val onRoomStatus: (String) -> Unit,
    private val onKicked: (String) -> Unit,
    private val onError: (String) -> Unit,
    private val onEntry: (Danmaku) -> Unit = {},
    private val onMute: (String) -> Unit = {},
    private val onMicUpdated: () -> Unit = {},
    private val onPvUpdated: () -> Unit = {},
    private val onPvBusy: (Boolean, Long, Int) -> Unit = { _, _, _ -> },
) {
    private var socket: Socket? = null
    @Volatile
    private var closed = false

    fun connect() {
        closed = false
        try {
            val options = IO.Options.builder()
                .setTransports(arrayOf("websocket"))
                .setReconnection(true)
                .setAuth(mapOf("token" to (token ?: "")))
                .build()
            val s = IO.socket(URI.create(serverUrl), options)
            socket = s
            s.on(Socket.EVENT_CONNECT) {
                if (!closed) {
                    onConnected()
                    s.emit("join_room", JSONObject().put("roomId", roomId))
                }
            }
            s.on(Socket.EVENT_CONNECT_ERROR) {
                if (!closed) onError("聊天连接失败，正在重连…")
            }
            s.on("join_denied") { args ->
                val reason = (args.firstOrNull() as? JSONObject)?.optString("reason").orEmpty()
                if (!closed) onError(when (reason) {
                    "password" -> "房间需要密码才能进入"
                    "kicked" -> "你已被房主移出房间"
                    "blacklisted" -> "你已被禁止进入该直播间"
                    "maintenance" -> "房间维护中"
                    else -> "无法进入直播间"
                })
            }
            s.on("danmaku") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) {
                    onDanmaku(
                        Danmaku(
                            id = o.optString("id"),
                            name = o.optString("name"),
                            content = o.optString("content"),
                            ts = o.optLong("ts"),
                            userId = o.optString("userId").ifBlank { null },
                            guestId = o.optString("guestId").ifBlank { null },
                        ),
                    )
                }
            }
            s.on("room.entry") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) {
                    onEntry(
                        Danmaku(
                            id = "entry_${o.optString("userId")}_${o.optLong("ts")}",
                            name = o.optString("name"),
                            content = "",
                            ts = o.optLong("ts"),
                            entry = true,
                            effectTier = o.optInt("effectTier", 0),
                            levelBadge = o.optString("levelBadge"),
                        ),
                    )
                }
            }
            s.on("mute") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) {
                    val uid = o.optString("userId")
                    if (viewerUserId == null || uid == viewerUserId) {
                        val reason = o.optString("reason")
                        onMute(if (reason.isNotBlank()) "$reason，已被禁言" else "已被禁言")
                    }
                }
            }
            s.on("mic.updated") { if (!closed) onMicUpdated() }
            s.on("pv.updated") { if (!closed) onPvUpdated() }
            s.on("pv.busy") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) {
                    onPvBusy(
                        o.optBoolean("inCall", false),
                        o.optLong("expiresAt", 0L),
                        o.optInt("minutes", 0),
                    )
                }
            }
            s.on("gift") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) {
                    onGift(
                        GiftEvent(
                            id = o.optString("id"),
                            fromName = o.optString("fromName"),
                            fromUserId = o.optString("fromUserId"),
                            giftId = o.optString("giftId"),
                            giftName = o.optString("giftName"),
                            giftIcon = o.optString("giftIcon"),
                            price = o.optInt("price", 0),
                            count = o.optInt("count", 1),
                            ts = o.optLong("ts"),
                        ),
                    )
                }
            }
            s.on("redpacket.created") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) {
                    onRedpacketMessage(
                        Danmaku(
                            id = "rp-created-${o.optString("id")}",
                            name = "红包",
                            content = "🧧 有人发了一个红包（${o.optInt("total", 0)} 币 / ${o.optInt("count", 0)} 个）",
                            ts = o.optLong("ts"),
                        ),
                    )
                }
            }
            s.on("redpacket.claimed") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) {
                    onRedpacketMessage(
                        Danmaku(
                            id = "rp-claimed-${o.optString("redpacketId")}-${o.optLong("ts")}",
                            name = "红包",
                            content = "🧧 ${o.optString("userName", "观众")} 抢到 ${o.optInt("amount", 0)} 币",
                            ts = o.optLong("ts"),
                        ),
                    )
                }
            }
            s.on("lottery.started") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) {
                    onLotteryMessage(
                        Danmaku(
                            id = "lt-start-${o.optString("id")}",
                            name = "抽奖",
                            content = "🎉 抽奖开始：${o.optString("title")}（${o.optInt("winnerCount", 1)} 人）",
                            ts = o.optLong("ts"),
                        ),
                    )
                }
            }
            s.on("lottery.joined") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) {
                    onLotteryMessage(
                        Danmaku(
                            id = "lt-join-${o.optString("id")}-${o.optLong("ts")}",
                            name = "抽奖",
                            content = "🎉 有人参与了抽奖：${o.optString("title")}",
                            ts = o.optLong("ts"),
                        ),
                    )
                }
            }
            s.on("lottery.drawn") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                val names = o.optJSONArray("winnerNames")
                val list = mutableListOf<String>()
                if (names != null) for (i in 0 until names.length()) list.add(names.optString(i))
                if (!closed) {
                    onLotteryMessage(
                        Danmaku(
                            id = "lt-draw-${o.optString("id")}-${o.optLong("ts")}",
                            name = "抽奖",
                            content = "🎉 抽奖开奖：${list.joinToString("、").ifBlank { "无人中奖" }}",
                            ts = o.optLong("ts"),
                        ),
                    )
                }
            }
            s.on("presence") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) onPresence(o.optInt("viewerCount", o.optInt("registeredCount", 0)))
            }
            s.on("room.status") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                if (!closed) onRoomStatus(o.optString("status"))
            }
            s.on("room.kick") { args ->
                val o = args.firstOrNull() as? JSONObject ?: return@on
                val target = o.optString("userId")
                if (!closed && target.isNotBlank() && target == viewerUserId) {
                    onKicked(o.optString("reason", "你已被移出直播间"))
                }
            }
            s.connect()
        } catch (e: Exception) {
            onError(e.message ?: "聊天连接失败")
        }
    }

    fun close() {
        closed = true
        runCatching { socket?.off() }
        runCatching { socket?.disconnect() }
        socket = null
    }
}

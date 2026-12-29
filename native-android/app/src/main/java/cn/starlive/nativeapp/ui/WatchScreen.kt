package cn.starlive.nativeapp.ui

import android.os.Handler
import android.os.Looper
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.ApiException
import cn.starlive.nativeapp.data.Danmaku
import cn.starlive.nativeapp.data.Gift
import cn.starlive.nativeapp.data.GiftEvent
import cn.starlive.nativeapp.data.Redpacket
import cn.starlive.nativeapp.data.Room
import cn.starlive.nativeapp.data.RoomSocket
import cn.starlive.nativeapp.rtc.RtcEnvironment
import cn.starlive.nativeapp.rtc.WhepPlayer
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.webrtc.SurfaceViewRenderer

@Composable
private fun GiftBanner(gift: GiftEvent?, modifier: Modifier = Modifier) {
    AnimatedVisibility(
        visible = gift != null,
        enter = scaleIn(initialScale = 0.7f) + fadeIn(),
        exit = scaleOut(targetScale = 0.8f) + fadeOut(),
        modifier = modifier,
    ) {
        gift?.let { g ->
            Surface(
                color = Color(0xCC3B1F25),
                shape = RoundedCornerShape(20.dp),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 18.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(giftEmoji(g.giftId), fontSize = 32.sp)
                    Spacer(Modifier.width(8.dp))
                    Column {
                        Text(
                            text = "${g.fromName.ifBlank { "观众" }} 送出 ${g.giftName}",
                            color = Color.White,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text("×${g.count}", color = Color(0xFFFBBF24), fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

@Composable
fun WatchScreen(vm: AppViewModel, roomId: String) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val me by vm.user.collectAsStateWithLifecycle()
    val player = remember {
        ExoPlayer.Builder(context).build().apply { playWhenReady = true }
    }
    var room by remember { mutableStateOf<Room?>(null) }
    var playSid by remember { mutableStateOf<String?>(null) }
    var mediaUrl by remember { mutableStateOf<String?>(null) }
    var whepUrl by remember { mutableStateOf<String?>(null) }
    var hlsMode by remember { mutableStateOf(false) }
    var whepFailed by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var blocked by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var messages by remember { mutableStateOf<List<Danmaku>>(emptyList()) }
    var chatText by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var liveStatus by remember { mutableStateOf("") }
    var viewerCount by remember { mutableStateOf(0) }
    var socketConnected by remember { mutableStateOf(false) }
    var gifts by remember { mutableStateOf<List<Gift>>(emptyList()) }
    var giftOpen by remember { mutableStateOf(false) }
    var sendingGift by remember { mutableStateOf(false) }
    var giftBanner by remember { mutableStateOf<GiftEvent?>(null) }
    var giftBannerSeq by remember { mutableIntStateOf(0) }
    var redpackets by remember { mutableStateOf<List<Redpacket>>(emptyList()) }
    var redpacketOpen by remember { mutableStateOf(false) }
    var redpacketSending by remember { mutableStateOf(false) }
    var redpacketClaiming by remember { mutableStateOf("") }
    var redpacketVersion by remember { mutableStateOf(0) }
    var lottery by remember { mutableStateOf<JSONObject?>(null) }
    var lotteryOpen by remember { mutableStateOf(false) }
    var lotteryBusy by remember { mutableStateOf(false) }
    var lotteryResult by remember { mutableStateOf("") }
    var lotteryVersion by remember { mutableStateOf(0) }
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val whepPlayer = remember {
        WhepPlayer(context, vm.api) { mainHandler.post { whepFailed = true } }
    }
    val whepRenderer = remember {
        RtcEnvironment.ensure(context)
        SurfaceViewRenderer(context).apply {
            init(RtcEnvironment.eglBase.eglBaseContext, null)
            setEnableHardwareScaler(true)
            setMirror(false)
        }
    }

    fun addGift(g: GiftEvent) {
        val line = Danmaku(
            id = "gift-${g.id}",
            name = g.fromName,
            content = "🎁 送出 ${g.giftName} ×${g.count}",
            ts = g.ts,
        )
        messages = (messages + line).distinctBy { it.id }.sortedBy { it.ts }.takeLast(40)
        giftBanner = g
        giftBannerSeq += 1
    }

    BackHandler { vm.goHome() }

    DisposableEffect(player) {
        val listener = object : Player.Listener {
            override fun onPlayerError(err: PlaybackException) {
                error = "播放出错：${err.errorCodeName}"
            }
        }
        player.addListener(listener)
        onDispose {
            player.removeListener(listener)
            player.release()
        }
    }

    DisposableEffect(whepRenderer) {
        onDispose {
            whepPlayer.stop()
            whepRenderer.release()
        }
    }

    DisposableEffect(roomId) {
        val socket = RoomSocket(
            serverUrl = vm.api.serverUrl,
            token = vm.prefs.token,
            roomId = roomId,
            viewerUserId = me?.id,
            onConnected = { mainHandler.post { socketConnected = true } },
            onDanmaku = { d ->
                mainHandler.post {
                    messages = (messages + d).distinctBy { it.id }.sortedBy { it.ts }.takeLast(40)
                }
            },
            onGift = { g -> mainHandler.post { addGift(g) } },
            onRedpacketMessage = { d ->
                mainHandler.post {
                    messages = (messages + d).distinctBy { it.id }.sortedBy { it.ts }.takeLast(40)
                    if (redpacketOpen) redpacketVersion++
                }
            },
            onLotteryMessage = { d ->
                mainHandler.post {
                    messages = (messages + d).distinctBy { it.id }.sortedBy { it.ts }.takeLast(40)
                    if (lotteryOpen) lotteryVersion++
                }
            },
            onPresence = { count -> mainHandler.post { viewerCount = count } },
            onRoomStatus = { status -> mainHandler.post { liveStatus = status } },
            onKicked = { reason ->
                mainHandler.post {
                    error = reason
                    player.stop()
                    whepPlayer.stop()
                }
            },
            onError = { message -> mainHandler.post { if (error.isBlank()) error = message } },
        )
        socket.connect()
        onDispose { socket.close() }
    }

    LaunchedEffect(roomId) {
        try {
            val loaded = vm.api.getRoom(roomId)
            room = loaded
            playSid = loaded.playSid
            liveStatus = loaded.status
            viewerCount = loaded.viewerCount
            mediaUrl = vm.api.playbackUrlFor(loaded, loaded.playSid)
            whepUrl = if (loaded.roomType != "redirect") vm.api.whepUrlFor(loaded, loaded.playSid) else null
            hlsMode = whepUrl == null
            if (mediaUrl == null && whepUrl == null) error = "该直播间没有可播放地址"
            loading = false

            while (true) {
                if (!blocked) {
                    runCatching { vm.api.roomHeartbeat(roomId) }
                    val auth = vm.api.watchHeartbeat(roomId, playSid)
                    if (auth.denied) {
                        blocked = true
                        player.stop()
                        whepPlayer.stop()
                        error = when (auth.deniedReason) {
                            "insufficient_balance" -> "余额不足，无法继续观看"
                            "site_trial_expired" -> "全站试看已结束"
                            else -> "试看已结束或余额不足"
                        }
                    } else {
                        if (!auth.playSid.isNullOrBlank() && auth.playSid != playSid) {
                            playSid = auth.playSid
                            mediaUrl = vm.api.playbackUrlFor(loaded, playSid)
                            whepUrl = if (loaded.roomType != "redirect") vm.api.whepUrlFor(loaded, playSid) else null
                        }
                    }
                }
                delay(10_000)
            }
        } catch (e: Exception) {
            loading = false
            if (e is ApiException && e.code == 401) vm.logout()
            else error = vm.humanError(e)
        }
    }

    LaunchedEffect(roomId) {
        while (true) {
            try {
                val recent = vm.api.recentDanmaku(roomId)
                if (recent.isNotEmpty()) {
                    val merged = (messages + recent).distinctBy { it.id }.sortedBy { it.ts }.takeLast(40)
                    messages = merged
                }
            } catch (_: Exception) {
                // 聊天轮询失败不影响看直播
            }
            delay(2500)
        }
    }

    LaunchedEffect(whepUrl, hlsMode) {
        val url = whepUrl
        if (hlsMode || url.isNullOrBlank()) {
            whepPlayer.stop()
            return@LaunchedEffect
        }
        loading = true
        try {
            // 先让 SurfaceViewRenderer 挂到窗口上，再开始 WHEP。
            kotlinx.coroutines.delay(250)
            whepPlayer.start(url, whepRenderer)
            loading = false
            error = ""
            runCatching { player.stop() }
        } catch (e: Exception) {
            loading = false
            whepPlayer.stop()
            whepFailed = true
            error = "WHEP 连接失败，已切换 HLS"
        }
    }

    LaunchedEffect(whepFailed) {
        if (whepFailed) {
            whepPlayer.stop()
            hlsMode = true
        }
    }

    LaunchedEffect(hlsMode, mediaUrl) {
        if (!hlsMode) {
            runCatching { player.stop() }
            return@LaunchedEffect
        }
        val url = mediaUrl
        if (url.isNullOrBlank()) return@LaunchedEffect
        runCatching {
            player.setMediaItem(MediaItem.fromUri(url))
            player.prepare()
            player.play()
        }
        loading = false
    }

    LaunchedEffect(Unit) {
        runCatching { vm.api.giftList() }.onSuccess { gifts = it }
    }

    LaunchedEffect(redpacketOpen, redpacketVersion) {
        if (redpacketOpen) {
            runCatching { vm.api.redpacketList(roomId) }.onSuccess { redpackets = it }
        }
    }

    LaunchedEffect(lotteryOpen, lotteryVersion) {
        if (lotteryOpen) {
            runCatching { vm.api.lotteryCurrent(roomId) }.onSuccess { lottery = it }
        }
    }

    LaunchedEffect(messages.size) {
        if (messages.isNotEmpty()) {
            runCatching { listState.animateScrollToItem(messages.size - 1) }
        }
    }

    LaunchedEffect(giftBannerSeq) {
        if (giftBanner != null) {
            delay(2500)
            giftBanner = null
        }
    }

    Column(Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 6.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = { vm.goHome() }) {
                Text("‹ 返回", color = AppText)
            }
            Column(Modifier.weight(1f)) {
                Text(
                    text = room?.title ?: "直播间",
                    color = AppText,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = "👀 $viewerCount  ·  ${if (liveStatus == "active") "直播中" else liveStatus.ifBlank { "加载中" }}",
                    color = AppMuted,
                    fontSize = 11.sp,
                )
            }
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(300.dp)
                .background(Color.Black),
            contentAlignment = Alignment.Center,
        ) {
            if (!hlsMode) {
                AndroidView(
                    factory = { whepRenderer },
                    modifier = Modifier.fillMaxSize(),
                )
            }
            if (hlsMode) {
                AndroidView(
                    factory = { ctx ->
                        PlayerView(ctx).apply {
                            this.player = player
                            useController = true
                            setShutterBackgroundColor(android.graphics.Color.BLACK)
                        }
                    },
                    modifier = Modifier.fillMaxSize(),
                )
            }
            if (loading) {
                CircularProgressIndicator(color = BrandRed)
            }
            GiftBanner(
                gift = giftBanner,
                modifier = Modifier.align(Alignment.TopCenter).padding(top = 10.dp),
            )
            if (error.isNotBlank()) {
                Surface(
                    color = Color(0xAA000000),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.padding(16.dp),
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(
                            text = error,
                            color = Color(0xFFFFC9CC),
                            fontSize = 12.sp,
                        )
                        if (blocked) {
                            TextButton(onClick = { vm.openRecharge() }) {
                                Text("去充值", color = BrandBlue, fontSize = 12.sp)
                            }
                        }
                    }
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = if (blocked) {
                    "已暂停（付费/试看限制）"
                } else if (room?.isPaid == true) {
                    "付费直播 ${room?.pricePerMinCoins} 币/分钟"
                } else {
                    if (socketConnected) "弹幕 · 实时" else "弹幕 · 连接中"
                },
                color = AppMuted,
                fontSize = 11.sp,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = {
                lotteryOpen = true
                lotteryResult = ""
                lotteryVersion++
            }, enabled = !blocked) {
                Text("🎉 抽奖", color = if (blocked) AppMuted else Color(0xFFFBBF24), fontSize = 12.sp)
            }
            TextButton(onClick = {
                redpacketOpen = true
                redpacketVersion++
            }, enabled = !blocked) {
                Text("🧧 红包", color = if (blocked) AppMuted else BrandRed, fontSize = 12.sp)
            }
            TextButton(onClick = { giftOpen = true }, enabled = !blocked) {
                Text("🎁 礼物", color = if (blocked) AppMuted else BrandBlue, fontSize = 12.sp)
            }
        }

        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .background(AppBg)
                .padding(horizontal = 12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            items(messages, key = { it.id.ifBlank { "${it.ts}-${it.content.hashCode()}" } }) { msg ->
                Row(Modifier.fillMaxWidth()) {
                    Text(
                        text = if (msg.name.isBlank()) "观众" else msg.name,
                        color = BrandBlue,
                        fontSize = 12.sp,
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(text = msg.content, color = AppText, fontSize = 13.sp)
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedTextField(
                value = chatText,
                onValueChange = { chatText = it },
                placeholder = { Text("说点什么…", fontSize = 13.sp) },
                singleLine = true,
                modifier = Modifier.weight(1f),
                enabled = !blocked,
            )
            Spacer(Modifier.width(8.dp))
            Button(
                onClick = {
                    val text = chatText.trim()
                    if (text.isNotEmpty() && !sending) {
                        sending = true
                        scope.launch {
                            try {
                                vm.api.sendDanmaku(roomId, text)
                                chatText = ""
                            } catch (e: Exception) {
                                vm.showMessage(vm.humanError(e))
                            } finally {
                                sending = false
                            }
                        }
                    }
                },
                enabled = !sending && !blocked,
                colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
            ) {
                Text("发送", color = Color.White)
            }
        }
    }

    if (giftOpen) {
        GiftPanel(
            gifts = gifts,
            sending = sendingGift,
            onDismiss = { if (!sendingGift) giftOpen = false },
            onSend = { gift, count ->
                if (!sendingGift) {
                    sendingGift = true
                    scope.launch {
                        try {
                            val event = vm.api.sendGift(roomId, gift.id, count)
                            addGift(event)
                            vm.showMessage("已送出 ${gift.name} ×$count")
                            giftOpen = false
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            sendingGift = false
                        }
                    }
                }
            },
        )
    }

    if (lotteryOpen) {
        val isOwner = room != null && me?.id == room?.ownerId
        LotteryPanel(
            lottery = lottery,
            isOwner = isOwner,
            busy = lotteryBusy,
            result = lotteryResult,
            onDismiss = { if (!lotteryBusy) lotteryOpen = false },
            onCreate = { title, winnerCount, durationSec ->
                if (!lotteryBusy) {
                    if (title.isBlank() || winnerCount !in 1..100 || durationSec !in 10..3600) {
                        vm.showMessage("请填写标题、中奖人数 1-100、时长 10-3600 秒")
                    } else {
                        lotteryBusy = true
                        scope.launch {
                            try {
                                vm.api.createLottery(roomId, title, winnerCount, durationSec)
                                vm.showMessage("抽奖已发起")
                                lotteryVersion++
                            } catch (e: Exception) {
                                vm.showMessage(vm.humanError(e))
                            } finally {
                                lotteryBusy = false
                            }
                        }
                    }
                }
            },
            onJoin = { id ->
                if (!lotteryBusy) {
                    lotteryBusy = true
                    scope.launch {
                        try {
                            vm.api.joinLottery(id)
                            vm.showMessage("已参与抽奖")
                            lotteryVersion++
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            lotteryBusy = false
                        }
                    }
                }
            },
            onDraw = { id ->
                if (!lotteryBusy) {
                    lotteryBusy = true
                    scope.launch {
                        try {
                            val result = vm.api.drawLottery(id)
                            val arr = result.optJSONArray("winnerNames")
                            val names = mutableListOf<String>()
                            if (arr != null) for (i in 0 until arr.length()) names.add(arr.optString(i))
                            lotteryResult = if (names.isEmpty()) "本轮无人中奖" else "中奖：${names.joinToString("、")}"
                            vm.showMessage("抽奖已开奖")
                            lotteryVersion++
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            lotteryBusy = false
                        }
                    }
                }
            },
            onRefresh = { lotteryVersion++ },
        )
    }

    if (redpacketOpen) {
        RedpacketPanel(
            packets = redpackets,
            sending = redpacketSending,
            claimingId = redpacketClaiming,
            onDismiss = { if (redpacketClaiming.isBlank() && !redpacketSending) redpacketOpen = false },
            onCreate = { total, count, mode ->
                if (!redpacketSending) {
                    redpacketSending = true
                    scope.launch {
                        try {
                            vm.api.createRedpacket(roomId, total, count, mode)
                            vm.showMessage("红包已发送")
                            redpacketVersion++
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            redpacketSending = false
                        }
                    }
                }
            },
            onClaim = { packet ->
                if (redpacketClaiming.isBlank()) {
                    redpacketClaiming = packet.id
                    scope.launch {
                        try {
                            val amount = vm.api.claimRedpacket(packet.id)
                            vm.showMessage("抢到 $amount 星币")
                            redpacketVersion++
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            redpacketClaiming = ""
                        }
                    }
                }
            },
        )
    }
}

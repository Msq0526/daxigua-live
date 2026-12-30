package cn.starlive.nativeapp.data

import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.URI
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/**
 * 现有 NestJS 服务的 API 客户端。保持和 RN 端同一套 /api 协议：
 * 成功响应 {code:0,message:"ok",data}; 鉴权使用 Authorization: Bearer <JWT>。
 */
class ApiClient(private val prefs: AppPrefs) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val sdpMedia = "application/sdp".toMediaType()

    val serverUrl: String get() = prefs.serverUrl

    fun updateServerUrl(url: String) {
        prefs.serverUrl = normalizeServerUrl(url) ?: error("地址格式不正确；公网服务器必须使用 https://")
    }

    /** 登录；成功后保存 token 和完整用户资料（登录接口本身不带 permissions）。 */
    suspend fun login(account: String, password: String): AuthResult = withContext(Dispatchers.IO) {
        val body = JSONObject().put("account", account).put("password", password)
        val root = request("/auth/login", "POST", body, auth = false)
        val data = root.optJSONObject("data") ?: throw ApiException(-1, "登录失败，请稍后重试")
        val token = data.optString("token").ifBlank { throw ApiException(-1, "登录失败，请稍后重试") }
        prefs.token = token
        val loginUser = data.optJSONObject("user")?.toUser() ?: User()
        val me = me() ?: loginUser
        prefs.userJson = me.toJson().toString()
        prefs.lastAccount = account
        AuthResult(me, token)
    }

    /** 登录被密码策略拦下（ERR_PASSWORD_CHANGE_REQUIRED）后：用旧密码 + 新密码强制改密并登录。 */
    suspend fun forceChangePassword(account: String, oldPassword: String, newPassword: String): AuthResult =
        withContext(Dispatchers.IO) {
            val body = JSONObject()
                .put("account", account)
                .put("oldPassword", oldPassword)
                .put("newPassword", newPassword)
            val root = request("/auth/password-force-change", "POST", body, auth = false)
            val data = root.optJSONObject("data") ?: throw ApiException(-1, "修改失败，请稍后重试")
            val token = data.optString("token").ifBlank { throw ApiException(-1, "修改失败，请稍后重试") }
            prefs.token = token
            val loginUser = data.optJSONObject("user")?.toUser() ?: User()
            val me = me() ?: loginUser
            prefs.userJson = me.toJson().toString()
            prefs.lastAccount = account
            AuthResult(me, token)
        }

    suspend fun me(): User? = withContext(Dispatchers.IO) {
        val token = prefs.token ?: return@withContext null
        try {
            val root = request("/auth/me", "GET", null, auth = true)
            val user = root.optJSONObject("data")?.optJSONObject("user")
            if (user == null) {
                prefs.token = null
                prefs.userJson = null
                null
            } else {
                user.toUser()
            }
        } catch (e: ApiException) {
            if (e.code == 401) {
                prefs.token = null
                prefs.userJson = null
                null
            } else {
                throw e
            }
        }
    }

    fun cachedUser(): User? = prefs.userJson?.let {
        runCatching { JSONObject(it).toUser() }.getOrNull()
    }

    fun encodeUser(user: User): String = user.toJson().toString()

    suspend fun plaza(): List<Room> = withContext(Dispatchers.IO) {
        val root = request("/room/plaza", "GET", null, auth = true)
        val arr = root.optJSONObject("data")?.optJSONArray("rooms")
        arr?.toRoomList() ?: emptyList()
    }

    suspend fun roomList(q: String? = null): List<Room> = withContext(Dispatchers.IO) {
        val path = if (q.isNullOrBlank()) "/room/list" else "/room/list?q=${enc(q)}"
        val root = request(path, "GET", null, auth = true)
        root.optJSONArray("data")?.toRoomList() ?: emptyList()
    }

    suspend fun tagsList(): JSONArray = withContext(Dispatchers.IO) {
        request("/tags/list", "GET", null, auth = true).optJSONArray("data") ?: JSONArray()
    }

    fun roomThumbnailUrl(roomId: String): String =
        "${serverUrl.trimEnd('/')}/api/room/thumbnail?roomId=${enc(roomId)}"

    suspend fun myRooms(): List<Room> = withContext(Dispatchers.IO) {
        val root = request("/room/list?mine=true", "GET", null, auth = true)
        root.optJSONArray("data")?.toRoomList() ?: emptyList()
    }

    suspend fun getRoom(roomId: String, password: String? = null): Room =
        withContext(Dispatchers.IO) {
            val q = if (password.isNullOrEmpty()) {
                "/room/get?roomId=${enc(roomId)}"
            } else {
                "/room/get?roomId=${enc(roomId)}&password=${enc(password)}"
            }
            val root = request(q, "GET", null, auth = true)
            root.optJSONObject("data")?.toRoom() ?: throw ApiException(-1, "直播间加载失败，请稍后重试")
        }

    suspend fun createRoom(title: String, announcement: String = "", isPublic: Boolean = true): Room =
        withContext(Dispatchers.IO) {
            val body = JSONObject()
                .put("title", title)
                .put("isPublic", isPublic)
                .put("announcement", announcement)
            val root = request("/room/create", "POST", body, auth = true)
            root.optJSONObject("data")?.toRoom() ?: throw ApiException(-1, "创建直播间失败，请稍后重试")
        }

    suspend fun recentDanmaku(roomId: String): List<Danmaku> = withContext(Dispatchers.IO) {
        val root = request("/danmaku/recent?roomId=${enc(roomId)}", "GET", null, auth = true)
        val arr = root.optJSONArray("data")
        arr?.toDanmakuList() ?: emptyList()
    }

    suspend fun sendDanmaku(roomId: String, content: String) = withContext(Dispatchers.IO) {
        val body = JSONObject().put("roomId", roomId).put("content", content)
        request("/danmaku/send", "POST", body, auth = true)
    }

    suspend fun roomHeartbeat(roomId: String) = withContext(Dispatchers.IO) {
        request("/room/${enc(roomId)}/heartbeat", "POST", JSONObject(), auth = true)
    }

    suspend fun watchHeartbeat(roomId: String, sid: String?): WatchAuthorization =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("roomId", roomId)
            if (!sid.isNullOrBlank()) body.put("sid", sid)
            val result = requestRaw("/watch/heartbeat", "POST", body, auth = true, allow402 = true)
            val code = result.optInt("code", 0)
            val data = result.optJSONObject("data") ?: JSONObject()
            if (code == 402) {
                WatchAuthorization(denied = true, deniedReason = data.optString("reason", "trial_expired"))
            } else if (code != 0) {
                throw ApiException(code, result.optString("message", "观看心跳失败"))
            } else {
                WatchAuthorization(
                    mode = data.optString("mode", "trial"),
                    remainingSeconds = data.optInt("remainingSeconds", -1).takeIf { it >= 0 },
                    watchedSeconds = data.optInt("watchedSeconds", -1).takeIf { it >= 0 },
                    playSid = data.optString("playSid").takeIf { it.isNotBlank() },
                )
            }
        }

    /** 站内画质配置接口，注册时按 RN 端同样判断邮箱验证、邀请码是否开启。 */
    suspend fun features(): JSONObject = withContext(Dispatchers.IO) {
        request("/system/features", "GET", null, auth = false).optJSONObject("data") ?: JSONObject()
    }

    /** 备用域名（公开接口）：主域名连不上时 App 自动切换。 */
    suspend fun endpoints(): List<String> = withContext(Dispatchers.IO) {
        runCatching {
            request("/system/endpoints", "GET", null, auth = false)
                .optJSONObject("data")?.optJSONArray("domains")?.let { arr ->
                    (0 until arr.length()).mapNotNull { i ->
                        arr.optString(i).trim().takeIf { it.isNotEmpty() }
                    }
                } ?: emptyList()
        }.getOrDefault(emptyList())
    }

    suspend fun systemFeatures(): SystemFeatures = withContext(Dispatchers.IO) {
        val f = features()
        SystemFeatures(
            vodEnabled = f.optBoolean("vodEnabled", false),
            momentsEnabled = f.optBoolean("momentsEnabled", false),
            paidRoomEnabled = f.optBoolean("paidRoomEnabled", false),
            webrtcPlaybackEnabled = f.optBoolean("webrtcPlaybackEnabled", true),
            lotteryEnabled = f.optBoolean("lotteryEnabled", true),
            registrationEnabled = f.optBoolean("registrationEnabled", true),
            emailVerifyRequired = f.optBoolean("emailVerifyRequired", true),
            inviteCodeEnabled = f.optBoolean("inviteCodeEnabled", false),
            passwordPolicyEnabled = f.optBoolean("passwordPolicyEnabled", false),
        )
    }

    suspend fun vodList(tag: String? = null): List<VodCard> = withContext(Dispatchers.IO) {
        val path = if (tag.isNullOrBlank()) "/vod/list" else "/vod/list?tag=${enc(tag)}"
        val root = request(path, "GET", null, auth = true)
        val arr = root.optJSONArray("data") ?: return@withContext emptyList()
        buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val cover = o.optString("cover").ifBlank { null }
                add(
                    VodCard(
                        id = o.optString("id"),
                        name = o.optString("name"),
                        cover = cover,
                        category = o.optString("category"),
                        playCount = o.optInt("playCount", 0),
                    ),
                )
            }
        }
    }

    suspend fun vodTags(): List<VodTag> = withContext(Dispatchers.IO) {
        val root = request("/vod/tags", "GET", null, auth = true)
        val arr = root.optJSONArray("data") ?: return@withContext emptyList()
        buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(VodTag(id = o.optString("id"), name = o.optString("name"), count = o.optInt("count", 0)))
            }
        }
    }

    suspend fun myEarnings(range: String = "today", date: String? = null, month: String? = null): EarningsSummary =
        withContext(Dispatchers.IO) {
            val q = StringBuilder("/room/my-earnings?range=").append(enc(range))
            if (!date.isNullOrBlank()) q.append("&date=").append(enc(date))
            if (!month.isNullOrBlank()) q.append("&month=").append(enc(month))
            val d = request(q.toString(), "GET", null, auth = true).optJSONObject("data") ?: JSONObject()
            val daily = mutableListOf<EarningsDaily>()
            d.optJSONArray("daily")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    daily += EarningsDaily(
                        date = o.optString("date"),
                        coins = o.optInt("coins"),
                        sessionCount = o.optInt("sessionCount"),
                        giftCount = o.optInt("giftCount"),
                    )
                }
            }
            val sessions = mutableListOf<EarningsSession>()
            d.optJSONArray("sessions")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    sessions += EarningsSession(
                        id = o.optString("id"),
                        roomId = o.optString("roomId"),
                        title = o.optString("title").ifBlank { null },
                        startedAt = o.optLong("startedAt"),
                        endedAt = o.optLong("endedAt").takeIf { it > 0 },
                        durationSeconds = o.optInt("durationSeconds"),
                        coins = o.optInt("coins"),
                        giftCount = o.optInt("giftCount"),
                        status = o.optString("status"),
                    )
                }
            }
            EarningsSummary(
                label = d.optString("label"),
                totalCoins = d.optInt("totalCoins"),
                sessionCount = d.optInt("sessionCount"),
                giftCount = d.optInt("giftCount"),
                avgCoins = d.optInt("avgCoins"),
                daily = daily,
                sessions = sessions,
            )
        }

    suspend fun vodHot(): List<VodCard> = withContext(Dispatchers.IO) {
        val arr = request("/vod/hot", "GET", null, auth = true).optJSONArray("data") ?: return@withContext emptyList()
        buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(
                    VodCard(
                        id = o.optString("id"),
                        name = o.optString("name"),
                        cover = o.optString("cover").ifBlank { null },
                        category = o.optString("category"),
                        playCount = o.optInt("playCount", 0),
                    ),
                )
            }
        }
    }

    suspend fun vodPlayUrl(id: String): String = withContext(Dispatchers.IO) {
        val root = request("/vod/${enc(id)}/play", "GET", null, auth = true)
        val url = root.optJSONObject("data")?.optString("playUrl").orEmpty()
        if (url.isBlank()) throw ApiException(-1, "播放地址获取失败")
        normalizeMediaUrl(url) ?: url
    }

    /** 最新安装包；服务端只返回版本名和相对下载地址，这里补全成手机可访问的地址。 */
    suspend fun appLatest(): AppUpdateInfo? = withContext(Dispatchers.IO) {
        val data = request("/system/app-latest", "GET", null, auth = false).optJSONObject("data")
            ?: return@withContext null
        val version = data.optString("version").takeIf { it.isNotBlank() } ?: return@withContext null
        val url = normalizeMediaUrl(data.optString("url")) ?: return@withContext null
        AppUpdateInfo(
            version = version,
            url = url,
            sizeBytes = data.optLong("sizeBytes", 0L),
        )
    }

    /**
     * 下载整个 APK 到私有目录。只下载到 .part，完成才改名；调用方再用服务端 sizeBytes 校验。
     * 返回文件字节数；进度回调在 IO 线程执行。
     */
    suspend fun downloadAppApk(
        url: String,
        dest: File,
        onProgress: (received: Long, total: Long?) -> Unit,
    ): Long = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(url).get().build()
        http.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) throw ApiException(resp.code, "下载安装包失败，请稍后重试")
            val body = resp.body ?: throw ApiException(-1, "下载安装包失败，请稍后重试")
            val total = body.contentLength().takeIf { it > 0 }
            val part = File(dest.parentFile, dest.name + ".part")
            dest.parentFile?.mkdirs()
            var received = 0L
            body.byteStream().use { input ->
                FileOutputStream(part).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        received += read
                        onProgress(received, total)
                    }
                }
            }
            if (!part.renameTo(dest)) {
                part.copyTo(dest, overwrite = true)
                part.delete()
            }
            received
        }
    }

    suspend fun sendEmailCode(email: String) = withContext(Dispatchers.IO) {
        request("/auth/send-code", "POST", JSONObject().put("email", email), auth = false)
    }

    suspend fun register(
        username: String,
        password: String,
        email: String? = null,
        emailCode: String? = null,
        inviteCode: String? = null,
    ): AuthResult = withContext(Dispatchers.IO) {
        val body = JSONObject().put("username", username).put("password", password)
        if (!email.isNullOrBlank()) body.put("email", email)
        if (!emailCode.isNullOrBlank()) body.put("emailCode", emailCode)
        if (!inviteCode.isNullOrBlank()) body.put("inviteCode", inviteCode)
        val root = request("/auth/register", "POST", body, auth = false)
        val data = root.optJSONObject("data") ?: throw ApiException(-1, "注册失败，请稍后重试")
        val token = data.optString("token").ifBlank { throw ApiException(-1, "注册失败，请稍后重试") }
        prefs.token = token
        val me = me() ?: data.optJSONObject("user")?.toUser() ?: User()
        prefs.userJson = me.toJson().toString()
        AuthResult(me, token)
    }

    /** 我的开播申请（含最近一条历史，便于展示拒绝原因）；没有申请返回 null。 */
    suspend fun broadcastMy(): BroadcastApplication? = withContext(Dispatchers.IO) {
        val data = request("/broadcast/my", "GET", null, auth = true).optJSONObject("data")
            ?: return@withContext null
        BroadcastApplication(
            id = data.optString("id"),
            status = data.optString("status"),
            note = data.optString("note"),
            rejectReason = data.optString("rejectReason"),
            createdAt = data.optLong("createdAt", 0L),
            reviewedAt = data.optLong("reviewedAt", 0L),
        )
    }

    /** 提交开播申请；一人同时只允许一条 pending（重复申请由服务端报 409）。 */
    suspend fun broadcastApply(note: String? = null) = withContext(Dispatchers.IO) {
        val body = JSONObject()
        if (!note.isNullOrBlank()) body.put("note", note.trim().take(255))
        request("/broadcast/apply", "POST", body, auth = true)
    }

    suspend fun setPaidRoom(roomId: String, enabled: Boolean, pricePerMinCoins: Int): JSONObject =
        withContext(Dispatchers.IO) {
            val body = JSONObject()
                .put("enabled", enabled)
                .put("pricePerMinCoins", pricePerMinCoins)
            request("/room/${enc(roomId)}/paid-toggle", "POST", body, auth = true)
                .optJSONObject("data") ?: JSONObject()
        }

    suspend fun withdrawalAccount(): Pair<String, String> = withContext(Dispatchers.IO) {
        val d = request("/withdrawal/distribute", "GET", null, auth = true).optJSONObject("data") ?: JSONObject()
        d.optString("payeeId") to d.optString("payeeName")
    }

    suspend fun setWithdrawalAccount(payeeId: String, payeeName: String) = withContext(Dispatchers.IO) {
        val body = JSONObject().put("payeeId", payeeId).put("payeeName", payeeName)
        request("/withdrawal/distribute", "POST", body, auth = true)
    }

    suspend fun requestWithdrawal(amount: Int): String = withContext(Dispatchers.IO) {
        request("/withdrawal/request", "POST", JSONObject().put("amount", amount), auth = true)
            .optJSONObject("data")?.optString("id").orEmpty()
    }

    suspend fun updateProfile(name: String, email: String, avatarUrl: String?): User =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("name", name).put("email", email)
            if (avatarUrl != null) body.put("avatarUrl", avatarUrl)
            val root = request("/auth/profile-update", "POST", body, auth = true)
            val user = root.optJSONObject("data")?.optJSONObject("user")?.toUser()
                ?: throw ApiException(-1, "资料保存失败，请稍后重试")
            prefs.userJson = user.toJson().toString()
            user
        }

    suspend fun changePassword(oldPassword: String, newPassword: String) =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("oldPassword", oldPassword).put("newPassword", newPassword)
            val root = request("/auth/password-change", "POST", body, auth = true)
            val token = root.optJSONObject("data")?.optString("token").orEmpty()
            if (token.isNotBlank()) prefs.token = token
        }

    suspend fun publicConfig(): JSONObject = withContext(Dispatchers.IO) {
        request("/system/config", "GET", null, auth = false).optJSONObject("data") ?: JSONObject()
    }

    /** 客服自定义二维码；未上传时返回 null。 */
    suspend fun customerServiceQr(): ByteArray? = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(serverUrl.trimEnd('/') + "/api/cs/qr").get().build()
        http.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful || resp.code == 204) return@withContext null
            resp.body?.bytes()?.takeIf { it.isNotEmpty() }
        }
    }

    suspend fun paymentProviders(): List<String> = withContext(Dispatchers.IO) {
        val arr = request("/payment/providers", "GET", null, auth = false)
            .optJSONObject("data")?.optJSONArray("providers") ?: JSONArray()
        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() } }
    }

    suspend fun createPaymentOrder(coins: Int, provider: String): CreatedPayment =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("coins", coins).put("provider", provider)
            val d = request("/payment/create-order", "POST", body, auth = true)
                .optJSONObject("data") ?: JSONObject()
            val payResult = d.optJSONObject("payResult")
            CreatedPayment(
                orderId = d.optString("orderId"),
                amount = d.optDouble("amount", 0.0),
                coins = d.optInt("coins", coins),
                remarkCode = d.optString("remarkCode"),
                payType = payResult?.optString("type").orEmpty(),
                payPayload = payResult?.optString("payload").orEmpty(),
            )
        }

    suspend fun paymentOrders(limit: Int = 20): List<PaymentOrder> = withContext(Dispatchers.IO) {
        val arr = request("/payment/orders?limit=$limit", "GET", null, auth = true).optJSONArray("data") ?: JSONArray()
        (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            PaymentOrder(
                orderId = o.optString("orderId"),
                amount = o.optDouble("amount", 0.0),
                coins = o.optInt("coins", 0),
                provider = o.optString("provider"),
                status = o.optString("status", "pending"),
                remarkCode = o.optString("remarkCode"),
                createdAt = o.optLong("createdAt", 0L),
            )
        }
    }

    suspend fun claimPayment(orderId: String, payerNote: String, screenshotUrl: String? = null) =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("orderId", orderId)
            if (payerNote.isNotBlank()) body.put("payerNote", payerNote)
            if (!screenshotUrl.isNullOrBlank()) body.put("screenshotUrl", screenshotUrl)
            request("/payment/claim", "POST", body, auth = true)
        }

    /** 上传付款截图（multipart field=file）；返回服务端地址。 */
    suspend fun uploadClaimShot(bytes: ByteArray, mime: String): String = withContext(Dispatchers.IO) {
        val part = okhttp3.MultipartBody.Part.createFormData(
            "file",
            "claim.jpg",
            bytes.toRequestBody(mime.toMediaType()),
        )
        val form = okhttp3.MultipartBody.Builder()
            .setType(okhttp3.MultipartBody.FORM)
            .addPart(part)
            .build()
        val req = Request.Builder()
            .url(serverUrl.trimEnd('/') + "/api/payment/claim-shot")
            .header("Accept", "application/json")
            .apply { prefs.token?.let { header("Authorization", "Bearer $it") } }
            .post(form)
            .build()
        http.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            val root = runCatching { JSONObject(text) }.getOrNull()
            if (!resp.isSuccessful || (root?.optInt("code", 0) != 0)) {
                throw ApiException(root?.optInt("code", resp.code) ?: resp.code, root?.optString("message", "上传失败") ?: "上传失败")
            }
            root?.optJSONObject("data")?.optString("url").orEmpty()
        }
    }

    suspend fun momentsComments(postId: String): JSONArray = withContext(Dispatchers.IO) {
        request("/moments/posts/${enc(postId)}/comments", "GET", null, auth = true)
            .optJSONObject("data")?.optJSONArray("items") ?: JSONArray()
    }

    suspend fun addMomentComment(postId: String, content: String): JSONObject = withContext(Dispatchers.IO) {
        request("/moments/posts/${enc(postId)}/comments", "POST", JSONObject().put("content", content), auth = true)
            .optJSONObject("data") ?: JSONObject()
    }

    suspend fun deleteMomentPost(id: String) = withContext(Dispatchers.IO) {
        request("/moments/posts/${enc(id)}", "DELETE", null, auth = true)
    }

    suspend fun deleteMomentComment(id: String) = withContext(Dispatchers.IO) {
        request("/moments/comments/${enc(id)}", "DELETE", null, auth = true)
    }

    suspend fun reportMomentPost(id: String, reason: String) = withContext(Dispatchers.IO) {
        request("/moments/posts/${enc(id)}/report", "POST", JSONObject().put("reason", reason), auth = true)
    }

    suspend fun reportMomentComment(id: String, reason: String) = withContext(Dispatchers.IO) {
        request("/moments/comments/${enc(id)}/report", "POST", JSONObject().put("reason", reason), auth = true)
    }

    suspend fun uploadMomentImage(bytes: ByteArray, mime: String): String = withContext(Dispatchers.IO) {
        val part = okhttp3.MultipartBody.Part.createFormData(
            "file",
            "moment.jpg",
            bytes.toRequestBody(mime.toMediaType()),
        )
        val form = okhttp3.MultipartBody.Builder()
            .setType(okhttp3.MultipartBody.FORM)
            .addPart(part)
            .build()
        val req = Request.Builder()
            .url(serverUrl.trimEnd('/') + "/api/moments/images")
            .header("Accept", "application/json")
            .apply { prefs.token?.let { header("Authorization", "Bearer $it") } }
            .post(form)
            .build()
        http.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            val root = runCatching { JSONObject(text) }.getOrNull()
            if (!resp.isSuccessful || (root?.optInt("code", 0) != 0)) {
                throw ApiException(root?.optInt("code", resp.code) ?: resp.code, root?.optString("message", "上传失败") ?: "上传失败")
            }
            root?.optJSONObject("data")?.optString("url").orEmpty()
        }
    }

    suspend fun moderationMute(roomId: String, userId: String?, guestId: String?, durationSec: Int) =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("roomId", roomId).put("durationSec", durationSec)
            if (!userId.isNullOrBlank()) body.put("userId", userId)
            if (!guestId.isNullOrBlank()) body.put("guestId", guestId)
            request("/room-user-mute", "POST", body, auth = true)
        }

    suspend fun moderationKick(roomId: String, userId: String?, guestId: String?) = withContext(Dispatchers.IO) {
        val body = JSONObject().put("roomId", roomId)
        if (!userId.isNullOrBlank()) body.put("userId", userId)
        if (!guestId.isNullOrBlank()) body.put("guestId", guestId)
        request("/room-user-kick", "POST", body, auth = true)
    }

    suspend fun moderationBlacklist(roomId: String, userId: String?, guestId: String?) = withContext(Dispatchers.IO) {
        val body = JSONObject().put("roomId", roomId)
        if (!userId.isNullOrBlank()) body.put("userId", userId)
        if (!guestId.isNullOrBlank()) body.put("guestId", guestId)
        request("/room-user-blacklist", "POST", body, auth = true)
    }

    suspend fun createLotteryStatus(roomId: String): JSONObject? = withContext(Dispatchers.IO) {
        request("/lottery/status?roomId=${enc(roomId)}", "GET", null, auth = true).optJSONObject("data")
    }

    suspend fun pvList(roomId: String): PvCallView = withContext(Dispatchers.IO) {
        val d = request("/pv/list?roomId=${enc(roomId)}", "GET", null, auth = true).optJSONObject("data") ?: JSONObject()
        val pkgs = mutableListOf<PvPackage>()
        d.optJSONArray("packages")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                pkgs += PvPackage(minutes = o.optInt("minutes"), coins = o.optInt("coins"))
            }
        }
        val ownerView = d.optJSONObject("ownerView")
        val ownerActive = ownerView?.optJSONObject("active")?.let { o ->
            PvOwnerActive(
                id = o.optString("id"),
                userName = o.optString("userName"),
                minutes = o.optInt("minutes"),
                expiresAt = o.optLong("expiresAt"),
                sid = o.optString("sid"),
                whepUrl = o.optString("whepUrl").ifBlank { null },
                playbackUrl = o.optString("playbackUrl").ifBlank { null },
                ownerWhipUrl = o.optString("ownerWhipUrl").ifBlank { null },
                ownerPlaybackUrl = o.optString("ownerPlaybackUrl").ifBlank { null },
            )
        }
        val pending = mutableListOf<PvPending>()
        ownerView?.optJSONArray("pending")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                pending += PvPending(
                    id = o.optString("id"),
                    userName = o.optString("userName"),
                    minutes = o.optInt("minutes"),
                )
            }
        }
        val myCall = d.optJSONObject("myCall")?.let { o ->
            PvCall(
                callId = o.optString("callId"),
                status = o.optString("status"),
                minutes = o.optInt("minutes"),
                expiresAt = o.optLong("expiresAt"),
                whipUrl = o.optString("whipUrl").ifBlank { null },
                playbackUrl = o.optString("playbackUrl").ifBlank { null },
                sid = o.optString("sid").ifBlank { null },
                peerWhepUrl = o.optString("peerWhepUrl").ifBlank { null },
                peerPlaybackUrl = o.optString("peerPlaybackUrl").ifBlank { null },
                userName = o.optString("userName"),
            )
        }
        val busy = d.optJSONObject("busy")?.let { o ->
            PvBusy(
                inCall = o.optBoolean("inCall"),
                expiresAt = o.optLong("expiresAt"),
                minutes = o.optInt("minutes"),
                startedAt = o.optLong("startedAt"),
            )
        }
        PvCallView(
            pvEnabled = d.optBoolean("pvEnabled"),
            pvAvailable = d.optBoolean("pvAvailable"),
            packages = pkgs,
            isOwner = d.optBoolean("isOwner"),
            myCall = myCall,
            ownerActive = ownerActive,
            ownerPending = pending,
            pendingCount = d.optInt("pendingCount"),
            busy = busy,
        )
    }

    suspend fun pvApply(roomId: String, packageIndex: Int) = withContext(Dispatchers.IO) {
        request(
            "/pv/apply",
            "POST",
            JSONObject().put("roomId", roomId).put("packageIndex", packageIndex),
            auth = true,
        )
    }

    suspend fun pvApprove(callId: String) = withContext(Dispatchers.IO) {
        request("/pv/approve", "POST", JSONObject().put("callId", callId), auth = true)
    }

    suspend fun pvReject(callId: String) = withContext(Dispatchers.IO) {
        request("/pv/reject", "POST", JSONObject().put("callId", callId), auth = true)
    }

    suspend fun pvEnd(callId: String) = withContext(Dispatchers.IO) {
        request("/pv/end", "POST", JSONObject().put("callId", callId), auth = true)
    }

    suspend fun pvActiveStream(roomId: String): JSONObject? = withContext(Dispatchers.IO) {
        request("/pv/active-stream?roomId=${enc(roomId)}", "GET", null, auth = true).optJSONObject("data")
    }

    suspend fun micList(roomId: String): MicInfo = withContext(Dispatchers.IO) {
        val d = request("/mic/list?roomId=${enc(roomId)}", "GET", null, auth = true).optJSONObject("data") ?: JSONObject()
        fun seats(key: String): List<MicSeat> {
            val out = mutableListOf<MicSeat>()
            d.optJSONArray(key)?.let { arr ->
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    out += MicSeat(
                        id = o.optString("id"),
                        roomId = o.optString("roomId"),
                        userId = o.optString("userId"),
                        userName = o.optString("userName"),
                        seatNo = o.optInt("seatNo"),
                        priceCoins = o.optInt("priceCoins"),
                        status = o.optString("status"),
                        playbackUrl = o.optString("playbackUrl").ifBlank { null },
                        whepUrl = o.optString("whepUrl").ifBlank { null },
                    )
                }
            }
            return out
        }
        val mine = d.optJSONObject("myApplication")?.let { o ->
            MicSeat(
                id = o.optString("id"),
                roomId = o.optString("roomId"),
                userId = o.optString("userId"),
                userName = o.optString("userName"),
                seatNo = o.optInt("seatNo"),
                priceCoins = o.optInt("priceCoins"),
                status = o.optString("status"),
                playbackUrl = o.optString("playbackUrl").ifBlank { null },
                whepUrl = o.optString("whepUrl").ifBlank { null },
            )
        }
        MicInfo(
            enabled = d.optBoolean("enabled"),
            priceCoins = d.optInt("priceCoins"),
            maxSeats = d.optInt("maxSeats"),
            activeSeats = seats("activeSeats"),
            pending = seats("pending"),
            pendingCount = d.optInt("pendingCount"),
            myApplication = mine,
            isOwner = d.optBoolean("isOwner"),
        )
    }

    suspend fun micApply(roomId: String) = withContext(Dispatchers.IO) {
        request("/mic/apply", "POST", JSONObject().put("roomId", roomId), auth = true)
    }

    suspend fun micEnd(applicationId: String) = withContext(Dispatchers.IO) {
        request("/mic/end", "POST", JSONObject().put("applicationId", applicationId), auth = true)
    }

    suspend fun micApprove(applicationId: String, approve: Boolean) = withContext(Dispatchers.IO) {
        request(
            if (approve) "/mic/approve" else "/mic/reject",
            "POST",
            JSONObject().put("applicationId", applicationId),
            auth = true,
        )
    }

    suspend fun micPublish(): JSONObject = withContext(Dispatchers.IO) {
        request("/mic/publish", "GET", null, auth = true).optJSONObject("data") ?: JSONObject()
    }

    suspend fun syncPayment(orderId: String): JSONObject = withContext(Dispatchers.IO) {        request("/payment/order-sync", "POST", JSONObject().put("orderId", orderId), auth = true)
            .optJSONObject("data") ?: JSONObject()
    }

    suspend fun momentsFeed(page: Int = 1): JSONObject = withContext(Dispatchers.IO) {
        request("/moments/feed?page=$page&pageSize=20", "GET", null, auth = true)
            .optJSONObject("data") ?: JSONObject()
    }

    suspend fun momentsMine(page: Int = 1): JSONObject = withContext(Dispatchers.IO) {
        request("/moments/mine?page=$page&pageSize=20", "GET", null, auth = true)
            .optJSONObject("data") ?: JSONObject()
    }

    suspend fun createMomentPost(title: String, content: String, images: List<String> = emptyList()): JSONObject =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("title", title).put("content", content)
            if (images.isNotEmpty()) {
                val arr = JSONArray()
                images.forEach { arr.put(it) }
                body.put("images", arr)
            }
            request("/moments/posts", "POST", body, auth = true).optJSONObject("data") ?: JSONObject()
        }

    suspend fun toggleMomentLike(postId: String): JSONObject = withContext(Dispatchers.IO) {
        request("/moments/posts/${enc(postId)}/like", "POST", JSONObject(), auth = true)
            .optJSONObject("data") ?: JSONObject()
    }

    suspend fun lotteryCurrent(roomId: String): JSONObject? = withContext(Dispatchers.IO) {
        request("/lottery/get?roomId=${enc(roomId)}", "GET", null, auth = true).optJSONObject("data")
    }

    suspend fun createLottery(roomId: String, title: String, winnerCount: Int, durationSec: Int): JSONObject =
        withContext(Dispatchers.IO) {
            val body = JSONObject()
                .put("roomId", roomId)
                .put("title", title)
                .put("winnerCount", winnerCount)
                .put("durationSec", durationSec)
            request("/lottery/create", "POST", body, auth = true).optJSONObject("data") ?: JSONObject()
        }

    suspend fun joinLottery(lotteryId: String) = withContext(Dispatchers.IO) {
        request("/lottery/join", "POST", JSONObject().put("lotteryId", lotteryId), auth = true)
    }

    suspend fun drawLottery(lotteryId: String): JSONObject = withContext(Dispatchers.IO) {
        request("/lottery/draw", "POST", JSONObject().put("lotteryId", lotteryId), auth = true)
            .optJSONObject("data") ?: JSONObject()
    }

    suspend fun redpacketList(roomId: String): List<Redpacket> = withContext(Dispatchers.IO) {
        val arr = request("/redpacket/list?roomId=${enc(roomId)}", "GET", null, auth = true).optJSONArray("data") ?: JSONArray()
        (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            Redpacket(
                id = o.optString("id"),
                roomId = o.optString("roomId"),
                senderId = o.optString("senderId"),
                total = o.optInt("total", 0),
                count = o.optInt("count", 0),
                mode = o.optString("mode", "random"),
                claimed = o.optInt("claimed", 0),
                expired = o.optBoolean("expired", false),
                empty = o.optBoolean("empty", false),
                refunded = o.optBoolean("refunded", false),
            )
        }
    }

    suspend fun createRedpacket(roomId: String, total: Int, count: Int, mode: String): String =
        withContext(Dispatchers.IO) {
            val body = JSONObject()
                .put("roomId", roomId)
                .put("total", total)
                .put("count", count)
                .put("mode", mode)
            request("/redpacket/create", "POST", body, auth = true)
                .optJSONObject("data")?.optString("id").orEmpty()
        }

    suspend fun claimRedpacket(id: String): Int = withContext(Dispatchers.IO) {
        request("/redpacket/claim", "POST", JSONObject().put("redpacketId", id), auth = true)
            .optJSONObject("data")?.optInt("amount", 0) ?: 0
    }

    suspend fun roomRank(metric: String, period: String): JSONArray = withContext(Dispatchers.IO) {
        request("/rank/rooms?metric=$metric&period=$period", "GET", null, auth = true).optJSONArray("data") ?: JSONArray()
    }

    suspend fun userRank(metric: String, period: String): JSONArray = withContext(Dispatchers.IO) {
        request("/rank/users?metric=$metric&period=$period", "GET", null, auth = true).optJSONArray("data") ?: JSONArray()
    }

    suspend fun vipRank(): JSONArray = withContext(Dispatchers.IO) {
        request("/rank/vip", "GET", null, auth = true).optJSONArray("data") ?: JSONArray()
    }

    suspend fun giftEarnings(days: Int = 14): JSONObject = withContext(Dispatchers.IO) {
        request("/gift/earnings?days=$days", "GET", null, auth = true).optJSONObject("data") ?: JSONObject()
    }

    suspend fun giftList(): List<Gift> = withContext(Dispatchers.IO) {
        val root = request("/gift/list", "GET", null, auth = false)
        val arr = root.optJSONArray("data") ?: JSONArray()
        (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            Gift(
                id = o.optString("id"),
                name = o.optString("name"),
                price = o.optInt("price", 0),
                icon = o.optString("icon"),
            )
        }
    }

    suspend fun sendGift(roomId: String, giftId: String, count: Int): GiftEvent = withContext(Dispatchers.IO) {
        val body = JSONObject().put("roomId", roomId).put("giftId", giftId).put("count", count)
        val root = request("/gift/send", "POST", body, auth = true)
        val d = root.optJSONObject("data") ?: JSONObject()
        GiftEvent(
            id = d.optString("id"),
            fromName = d.optString("fromName"),
            fromUserId = d.optString("fromUserId"),
            giftId = d.optString("giftId", giftId),
            giftName = d.optString("giftName"),
            giftIcon = d.optString("giftIcon"),
            price = d.optInt("price", 0),
            count = d.optInt("count", count),
            ts = d.optLong("ts", System.currentTimeMillis()),
        )
    }

    suspend fun balance(): Balance = withContext(Dispatchers.IO) {
        val d = request("/balance", "GET", null, auth = true).optJSONObject("data") ?: JSONObject()
        Balance(
            coins = d.optInt("coins", 0),
            totalRecharged = d.optInt("totalRecharged", 0),
            totalWithdrawn = d.optInt("totalWithdrawn", 0),
        )
    }

    suspend fun vipStatus(): VipStatus = withContext(Dispatchers.IO) {
        val d = request("/vip/status", "GET", null, auth = true).optJSONObject("data") ?: JSONObject()
        val packages = mutableListOf<VipPackage>()
        d.optJSONArray("packages")?.let { arr ->
            for (i in 0 until arr.length()) {
                val p = arr.optJSONObject(i) ?: continue
                packages += VipPackage(
                    days = p.optInt("days", 0),
                    coins = p.optInt("coins", 0),
                    permanent = p.optBoolean("permanent", false),
                )
            }
        }
        VipStatus(
            active = d.optBoolean("active", false),
            expiresAt = d.optLong("expiresAt", 0L),
            priceCoins = d.optInt("priceCoins", 0),
            durationHours = d.optInt("durationHours", 0),
            enabled = d.optBoolean("enabled", false),
            freeTrialSeconds = d.optInt("freeTrialSeconds", 0),
            permanent = d.optBoolean("permanent", false),
            packages = packages,
        )
    }

    suspend fun purchaseVip(packageIndex: Int): JSONObject = withContext(Dispatchers.IO) {
        request("/vip/purchase", "POST", JSONObject().put("packageIndex", packageIndex), auth = true)
            .optJSONObject("data") ?: JSONObject()
    }

    fun whipUrlFor(room: Room): String? {
        val normalized = normalizeMediaUrl(room.whipUrl)
        if (!normalized.isNullOrBlank()) return normalized
        val key = room.streamKey ?: return null
        val token = room.publishToken ?: return null
        val scheme = mediaScheme()
        val host = mediaHost()
        val port = 8889
        return "$scheme://$host:$port/$key/whip?tok=${enc(token)}"
    }

    fun whepUrlFor(room: Room, sid: String? = room.playSid): String? {
        val normalized = normalizeMediaUrl(room.whepUrl) ?: return null
        return withPlayToken(normalized, sid)
    }

    fun playbackUrlFor(room: Room, sid: String? = room.playSid): String? {
        val normalized = normalizeMediaUrl(room.playbackUrl) ?: return null
        return withPlayToken(normalized, sid)
    }

    /**
     * 把服务端配置里返回的 localhost/127.0.0.1 流媒体地址改成手机实际能访问的站点主机。
     * 端口保留（流媒体通常是 8189/3000），协议沿用当前站点协议。
     */
    fun normalizeMediaUrl(input: String?): String? {
        if (input.isNullOrBlank()) return null
        if (input.startsWith("/")) return serverUrl.trimEnd('/') + input
        return try {
            val u = URI(input)
            val host = u.host?.lowercase()
            if (host == null || (host != "localhost" && host != "127.0.0.1")) {
                return input
            }
            val site = URI(serverUrl)
            val scheme = site.scheme ?: "http"
            val siteHost = site.host ?: return input
            val port = if (u.port > 0) u.port else site.port
            val rebuilt = URI(scheme, null, siteHost, port, u.path, u.query, null)
            rebuilt.toString()
        } catch (_: Exception) {
            input
        }
    }

    fun withPlayToken(url: String?, sid: String?): String? {
        if (url.isNullOrBlank() || sid.isNullOrBlank()) return url
        if (Regex("[?&]tok=").containsMatchIn(url)) return url
        return url + (if (url.contains("?")) "&" else "?") + "tok=" + enc(sid)
    }

    fun mediaHost(): String = URI(serverUrl).host ?: serverUrl.removePrefix("http://").removePrefix("https://")
        .substringBefore(":")

    fun mediaScheme(): String = URI(serverUrl).scheme ?: "http"

    fun normalizeServerUrl(input: String): String? {
        var s = input.trim()
        if (s.isEmpty()) return null
        if (!Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(s)) {
            // 未写协议时：局域网/测试地址补 http，公网域名默认 https。
            val host = s.substringBefore("/").substringBefore(":").lowercase()
            s = if (isLocalOrPrivateHost(host)) "http://$s" else "https://$s"
        }
        return try {
            val u = URI(s)
            val scheme = u.scheme?.lowercase() ?: return null
            val host = u.host?.lowercase() ?: return null
            if (scheme != "http" && scheme != "https") return null
            if (host == "localhost" || host == "127.0.0.1") return null
            if (host.isEmpty()) return null
            // 公网地址必须使用 HTTPS；只允许局域网/本机测试地址走 HTTP，避免登录密码和 token 明文传输。
            if (scheme == "http" && !isLocalOrPrivateHost(host)) return null
            val port = if (u.port > 0) ":${u.port}" else ""
            "$scheme://$host$port"
        } catch (_: Exception) {
            null
        }
    }

    private fun isLocalOrPrivateHost(host: String): Boolean {
        val h = host.lowercase()
        if (h == "10.0.2.2" || h.endsWith(".local") || h.endsWith(".lan")) return true
        val ip = h.split(".").map { it.toIntOrNull() ?: return false }
        if (ip.size != 4 || ip.any { it !in 0..255 }) return false
        return ip[0] == 10 ||
            (ip[0] == 192 && ip[1] == 168) ||
            (ip[0] == 172 && ip[1] in 16..31)
    }

    /** 直接 POST 原始 SDP 到 WHIP/WHEP 地址；返回 answer 和 Location。 */
    suspend fun sdpExchange(url: String, offerSdp: String): Pair<String, String?> =
        withContext(Dispatchers.IO) {
            val req = Request.Builder()
                .url(url)
                .post(offerSdp.toRequestBody(sdpMedia))
                .header("Accept", "application/sdp")
                .build()
            http.newCall(req).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    throw ApiException(resp.code, "直播连接失败，请稍后重试")
                }
                text to resp.header("Location")
            }
        }

    suspend fun deleteSession(location: String?) = withContext(Dispatchers.IO) {
        if (location.isNullOrBlank()) return@withContext
        runCatching {
            val req = Request.Builder().url(location).delete().build()
            http.newCall(req).execute().close()
        }
    }

    private suspend fun request(
        path: String,
        method: String,
        body: JSONObject?,
        auth: Boolean,
    ): JSONObject = withContext(Dispatchers.IO) {
        val root = requestRaw(path, method, body, auth)
        val code = root.optInt("code", 0)
        if (code != 0) throw ApiException(code, root.optString("message", "请求失败"))
        root
    }

    private fun requestRaw(
        path: String,
        method: String,
        body: JSONObject?,
        auth: Boolean,
        allow402: Boolean = false,
    ): JSONObject {
        // 多地址容错：当前主地址网络层失败（连接失败 / 超时）时依次尝试备份地址。
        // 仅 GET 与登录可安全重放；其它 POST 不自动重试，避免重复扣款/重复提交。
        val candidates = buildList {
            add(serverUrl.trimEnd('/'))
            addAll(prefs.serverFallbacks.map { it.trimEnd('/') })
        }.distinct().filter { it.isNotBlank() }
        val retryable = method == "GET" || path == "/auth/login"
        val tryList = if (retryable) candidates.take(3) else listOf(candidates.firstOrNull().orEmpty())
        var lastErr: Exception? = null
        for (base in tryList) {
            val builder = Request.Builder().url(base + "/api" + path)
            builder.header("Accept", "application/json")
            if (auth) prefs.token?.let { builder.header("Authorization", "Bearer $it") }
            val requestBody = body?.toString()?.toRequestBody(jsonMedia)
            when (method) {
                "GET" -> builder.get()
                "POST" -> builder.post(requestBody ?: "{}".toRequestBody(jsonMedia))
                "DELETE" -> builder.delete()
                else -> builder.method(method, requestBody)
            }
            try {
                http.newCall(builder.build()).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    val root = try {
                        if (text.isBlank()) JSONObject() else JSONObject(text)
                    } catch (_: Exception) {
                        throw ApiException(resp.code, "服务暂时不可用，请稍后重试")
                    }
                    if (!resp.isSuccessful && !(allow402 && resp.code == 402)) {
                        throw ApiException(
                            root.optInt("code", resp.code).takeIf { it != 0 } ?: resp.code,
                            root.optString("message", "服务暂时不可用，请稍后重试"),
                        )
                    }
                    // 成功：若当前不是主地址，把主地址切到这个可用地址
                    if (base != candidates.firstOrNull()) {
                        prefs.serverUrl = base
                    }
                    return root
                }
            } catch (e: ApiException) {
                // HTTP 错误说明服务器是通的，不换地址
                throw e
            } catch (e: Exception) {
                lastErr = e
            }
        }
        throw lastErr ?: ApiException(-1, "服务暂时不可用，请稍后重试")
    }

    private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")

    private fun JSONArray?.toRoomList(): List<Room> {
        if (this == null) return emptyList()
        return (0 until length()).mapNotNull { i -> optJSONObject(i)?.toRoom() }
    }

    private fun JSONArray.toDanmakuList(): List<Danmaku> {
        return (0 until length()).mapNotNull { i ->
            val o = optJSONObject(i) ?: return@mapNotNull null
            Danmaku(
                id = o.optString("id"),
                name = o.optString("name"),
                content = o.optString("content"),
                ts = o.optLong("ts"),
                userId = o.optString("userId").ifBlank { null },
                guestId = o.optString("guestId").ifBlank { null },
                entry = o.optBoolean("entry", false),
                effectTier = o.optInt("effectTier", 0),
                levelBadge = o.optString("levelBadge"),
            )
        }
    }

    private fun JSONObject.toUser(): User {
        val perms = mutableListOf<String>()
        optJSONArray("permissions")?.let { arr ->
            for (i in 0 until arr.length()) arr.optString(i).takeIf { it.isNotBlank() }?.let(perms::add)
        }
        return User(
            id = optString("id"),
            name = optString("name", optString("username")),
            username = optString("username"),
            email = optString("email"),
            avatarUrl = optString("avatarUrl").takeIf { it.isNotBlank() && it != "null" },
            isSuperAdmin = optBoolean("isSuperAdmin", false),
            permissions = perms,
            levelBadge = optString("levelBadge"),
            banned = optBoolean("banned", false),
            muted = optBoolean("muted", false),
            createdAt = optLong("createdAt", 0L),
        )
    }

    private fun JSONObject.toRoom(): Room = Room(
        id = optString("id"),
        title = optString("title"),
        ownerId = optString("ownerId"),
        isPublic = optBoolean("isPublic", true),
        status = optString("status", "idle"),
        announcement = optString("announcement"),
        roomType = optString("roomType", "normal"),
        playbackUrl = optString("playbackUrl").takeIf { it.isNotBlank() && it != "null" },
        whepUrl = optString("whepUrl").takeIf { it.isNotBlank() && it != "null" },
        streamId = optString("streamId").takeIf { it.isNotBlank() && it != "null" },
        streamKey = optString("streamKey").takeIf { it.isNotBlank() && it != "null" },
        publishToken = optString("publishToken").takeIf { it.isNotBlank() && it != "null" },
        playSid = optString("playSid").takeIf { it.isNotBlank() && it != "null" },
        whipUrl = optString("whipUrl").takeIf { it.isNotBlank() && it != "null" },
        viewerCount = optInt("viewerCount"),
        registeredCount = optInt("registeredCount"),
        guestCount = optInt("guestCount"),
        isPaid = optBoolean("isPaid", false),
        pricePerMinCoins = optInt("pricePerMinCoins"),
        banned = optBoolean("banned", false),
        watchDenied = optString("watchDenied").takeIf { it.isNotBlank() && it != "null" },
        createdAt = optLong("createdAt"),
        canModerate = optBoolean("canModerate", false),
        tags = optJSONArray("tags")?.let { arr ->
            (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() } }
        } ?: emptyList(),
        hostBusy = optJSONObject("hostBusy")?.let { o ->
            PvBusy(
                inCall = o.optBoolean("inCall"),
                expiresAt = o.optLong("expiresAt"),
                minutes = o.optInt("minutes"),
                startedAt = o.optLong("startedAt"),
            )
        },
    )

    private fun User.toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("name", name)
        .put("username", username)
        .put("email", email)
        .put("avatarUrl", avatarUrl ?: "")
        .put("isSuperAdmin", isSuperAdmin)
        .put("permissions", JSONArray(permissions))
        .put("levelBadge", levelBadge)
        .put("banned", banned)
        .put("muted", muted)
        .put("createdAt", createdAt)
}

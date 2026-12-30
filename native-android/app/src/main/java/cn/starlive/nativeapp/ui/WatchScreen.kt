package cn.starlive.nativeapp.ui

import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.ui.graphics.graphicsLayer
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
import cn.starlive.nativeapp.data.MicInfo
import cn.starlive.nativeapp.data.PvCallView
import cn.starlive.nativeapp.data.Redpacket
import cn.starlive.nativeapp.data.Room
import cn.starlive.nativeapp.data.VipPackage
import cn.starlive.nativeapp.data.RoomSocket
import cn.starlive.nativeapp.data.WatchAuthorization
import cn.starlive.nativeapp.rtc.RtcEnvironment
import cn.starlive.nativeapp.rtc.WhepPlayer
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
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
    val currencyName by vm.currencyName.collectAsStateWithLifecycle()
    val player = remember {
        ExoPlayer.Builder(context).build().apply { playWhenReady = true }
    }
    var room by remember { mutableStateOf<Room?>(null) }
    var playSid by remember { mutableStateOf<String?>(null) }
    var mediaUrl by remember { mutableStateOf<String?>(null) }
    var whepUrl by remember { mutableStateOf<String?>(null) }
    var hlsMode by remember { mutableStateOf(false) }
    var whepFailed by remember { mutableStateOf(false) }
    var whepConnected by remember { mutableStateOf(false) }
    var whepAttempt by remember { mutableIntStateOf(0) }
    var hlsReloadSeq by remember { mutableIntStateOf(0) }
    var playerErrorSeq by remember { mutableIntStateOf(0) }
    var playerRetries by remember { mutableIntStateOf(0) }
    var trialDeadlineMs by remember { mutableStateOf<Long?>(null) }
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
    val giftFx = remember { GiftFxState() }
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
    var micOpen by remember { mutableStateOf(false) }
    var micInfo by remember { mutableStateOf<MicInfo?>(null) }
    var micBusy by remember { mutableStateOf(false) }
    var micError by remember { mutableStateOf("") }
    var micVersion by remember { mutableIntStateOf(0) }
    var pvOpen by remember { mutableStateOf(false) }
    var pvView by remember { mutableStateOf<PvCallView?>(null) }
    var pvBusy by remember { mutableStateOf(false) }
    var pvError by remember { mutableStateOf("") }
    var pvVersion by remember { mutableIntStateOf(0) }
    var pvCallVisible by remember { mutableStateOf(false) }
    var pvAutoOpenedCallId by remember { mutableStateOf("") }
    var paywallKind by remember { mutableStateOf<String?>(null) }
    var payBusy by remember { mutableStateOf(false) }
    var payMsg by remember { mutableStateOf("") }
    var vipPackages by remember { mutableStateOf<List<VipPackage>>(emptyList()) }
    var vipPriceCoins by remember { mutableStateOf(0) }
    var vipDurationHours by remember { mutableStateOf(0) }
    var heartbeatVersion by remember { mutableIntStateOf(0) }
    var modTarget by remember { mutableStateOf<Danmaku?>(null) }
    var modBusy by remember { mutableStateOf(false) }
    var modMsg by remember { mutableStateOf("") }
    var trackVersion by remember { mutableIntStateOf(0) }
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val whepPlayer = remember {
        WhepPlayer(
            context = context,
            api = vm.api,
            onFailed = { mainHandler.post { whepFailed = true } },
            onConnected = { mainHandler.post { whepConnected = true } },
        )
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
        giftFx.push(g)
    }

    fun applyAuthorization(auth: WatchAuthorization) {
        if (auth.denied) {
            blocked = true
            paywallKind = auth.deniedReason ?: "trial_expired"
            trialDeadlineMs = null
            loading = false
            player.stop()
            whepPlayer.stop()
            error = when (auth.deniedReason) {
                "insufficient_balance" -> "余额不足，无法继续观看"
                "site_trial_expired", "trial_expired" -> "试看已结束，开通会员后可继续观看"
                else -> "试看已结束或余额不足"
            }
            return
        }
        blocked = false
        paywallKind = null
        trialDeadlineMs = if (auth.mode == "trial" && auth.remainingSeconds != null) {
            System.currentTimeMillis() + auth.remainingSeconds * 1000L
        } else {
            null
        }
        if (!auth.playSid.isNullOrBlank() && auth.playSid != playSid) {
            playSid = auth.playSid
            val loaded = room
            if (loaded != null) {
                mediaUrl = vm.api.playbackUrlFor(loaded, playSid)
                whepUrl = if (loaded.roomType != "redirect") {
                    vm.api.whepUrlFor(loaded, playSid)
                } else {
                    null
                }
            }
        }
    }

    fun reloadPlayback() {
        playerRetries = 0
        blocked = false
        paywallKind = null
        loading = true
        if (hlsMode) {
            hlsReloadSeq += 1
        } else {
            whepFailed = false
            whepAttempt += 1
        }
        heartbeatVersion += 1
    }

    BackHandler { vm.goHome() }

    DisposableEffect(player) {
        val listener = object : Player.Listener {
            override fun onPlayerError(err: PlaybackException) {
                if (!blocked && hlsMode) {
                    Log.w("WatchScreen", "HLS error code=${err.errorCodeName} retry=$playerRetries")
                    playerErrorSeq += 1
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying) {
                    error = ""
                    playerRetries = 0
                    loading = false
                }
            }
        }
        player.addListener(listener)
        onDispose {
            player.removeListener(listener)
            player.release()
        }
    }

    // 播放器错误不再立刻把用户挡在外面：先刷新播放凭据并自动重连几次。
    LaunchedEffect(playerErrorSeq) {
        if (playerErrorSeq == 0 || blocked) return@LaunchedEffect
        if (playerRetries >= 3) {
            loading = false
            error = "播放出错，请稍后重试"
            return@LaunchedEffect
        }
        playerRetries += 1
        error = ""
        loading = true
        delay(1200)
        try {
            val auth = vm.api.watchHeartbeat(roomId, playSid)
            applyAuthorization(auth)
            if (blocked) return@LaunchedEffect
            if (hlsMode) {
                hlsReloadSeq += 1
            } else {
                whepFailed = false
                whepAttempt += 1
            }
        } catch (e: Exception) {
            loading = false
            if (e is ApiException && e.code == 401) {
                vm.logout()
            } else {
                error = vm.humanError(e)
            }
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
            onEntry = { d ->
                mainHandler.post {
                    messages = (messages + d).distinctBy { it.id }.sortedBy { it.ts }.takeLast(40)
                }
            },
            onMicUpdated = { mainHandler.post { micVersion++ } },
            onPvUpdated = { mainHandler.post { pvVersion++ } },
            onPvBusy = { _, _, _ -> mainHandler.post { pvVersion++ } },
            onMute = { reason -> mainHandler.post { error = "🔇 $reason" } },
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
            if (mediaUrl == null && whepUrl == null) error = "暂时无法播放"
            loading = false
            runCatching {
                val vip = vm.api.vipStatus()
                vipPackages = vip.packages
                vipPriceCoins = vip.priceCoins
                vipDurationHours = vip.durationHours
            }
            // 进房即拦截（游客/试看用完）：直接弹付费墙，不等心跳
            when (loaded.watchDenied) {
                "insufficient_balance", "trial_expired" -> applyAuthorization(
                    WatchAuthorization(denied = true, deniedReason = loaded.watchDenied),
                )
            }

            while (true) {
                try {
                    if (!blocked) {
                        runCatching { vm.api.roomHeartbeat(roomId) }
                        val auth = vm.api.watchHeartbeat(roomId, playSid)
                        applyAuthorization(auth)
                    }
                } catch (e: Exception) {
                    // 单次心跳失败不能终止整个观看会话；否则 playSid 过期后会表现为 HLS 播放错误。
                    if (e is ApiException && e.code == 401) {
                        vm.logout()
                        break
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

    // 连麦信息：进房拉一次 + 麦位变化时重拉
    LaunchedEffect(roomId, micVersion) {
        runCatching { vm.api.micList(roomId) }.onSuccess { micInfo = it }
    }

    // 私密通话视图：进房拉一次 + pv 事件/每 5 秒轮询
    LaunchedEffect(roomId, pvVersion) {
        runCatching { vm.api.pvList(roomId) }.onSuccess { pvView = it }
    }
    LaunchedEffect(roomId) {
        while (true) {
            delay(5000)
            runCatching { vm.api.pvList(roomId) }.onSuccess { pvView = it }
        }
    }

    // 通话接通后自动进入通话页（每通电话只自动打开一次，用户「缩小」后不会反复弹回）
    val viewerActiveCallId = if (me?.id == room?.ownerId) {
        pvView?.ownerActive?.id
    } else {
        pvView?.myCall?.takeIf { it.status == "active" }?.callId
    }
    LaunchedEffect(viewerActiveCallId) {
        if (viewerActiveCallId == null) {
            pvCallVisible = false
            pvAutoOpenedCallId = ""
        } else if (viewerActiveCallId != pvAutoOpenedCallId) {
            pvAutoOpenedCallId = viewerActiveCallId
            pvOpen = false
            pvCallVisible = true
        }
    }

    // 心跳重开（购买会员 / 充值后）：让主循环恢复
    LaunchedEffect(heartbeatVersion) {
        if (heartbeatVersion > 0 && !blocked) {
            runCatching {
                val auth = vm.api.watchHeartbeat(roomId, playSid)
                applyAuthorization(auth)
                if (auth.denied) return@runCatching
                if (hlsMode) hlsReloadSeq += 1 else {
                    whepFailed = false
                    whepAttempt += 1
                }
            }
        }
    }

    // 连麦申请被房主同意后：把自己的摄像头推到麦位，并在本地显示小窗预览
    var micPublisher by remember { mutableStateOf<cn.starlive.nativeapp.rtc.NativePublisher?>(null) }
    var micPreviewRenderer by remember { mutableStateOf<SurfaceViewRenderer?>(null) }
    val micActiveId = micInfo?.myApplication?.takeIf { it.status == "active" }?.id
    DisposableEffect(micActiveId) {
        if (micActiveId == null) {
            micPublisher?.let { runCatching { it.stop() } }
            micPublisher = null
            micPreviewRenderer?.let { runCatching { it.release() } }
            micPreviewRenderer = null
        } else {
            val renderer = SurfaceViewRenderer(context).apply {
                init(RtcEnvironment.eglBase.eglBaseContext, null)
                setEnableHardwareScaler(true)
                setMirror(true)
            }
            micPreviewRenderer = renderer
            val cfg = cn.starlive.nativeapp.beauty.BeautyState.load(vm.prefs).toConfig()
            val pub = cn.starlive.nativeapp.rtc.NativePublisher(
                context = context,
                api = vm.api,
                onConnection = {},
                onError = { mainHandler.post { if (error.isBlank()) error = it } },
            )
            micPublisher = pub
            scope.launch {
                runCatching {
                    val info = vm.api.micPublish()
                    val whip = vm.api.normalizeMediaUrl(info.optString("whipUrl"))
                    if (!whip.isNullOrBlank()) pub.startWithUrl(whip, renderer, cfg)
                }.onFailure { error = it.message ?: "连麦推流失败" }
            }
        }
        onDispose {
            runCatching { micPublisher?.stop() }
            runCatching { micPreviewRenderer?.release() }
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

    LaunchedEffect(whepUrl, hlsMode, whepAttempt) {
        val url = whepUrl
        if (hlsMode || url.isNullOrBlank()) {
            whepPlayer.stop()
            return@LaunchedEffect
        }
        loading = true
        whepConnected = false
        try {
            // 先让 SurfaceViewRenderer 挂到窗口上，再开始 WHEP。
            kotlinx.coroutines.delay(250)
            whepPlayer.start(url, whepRenderer)
            // WebRTC 在部分网络下会黑屏到 ICE 超时（约 30 秒）。最多等 7 秒，连不上就立刻走 HLS。
            withTimeoutOrNull(7000) {
                while (!whepConnected && !whepFailed) delay(150)
            }
            if (whepConnected && !whepFailed) {
                loading = false
                error = ""
                runCatching { player.stop() }
            } else {
                whepPlayer.stop()
                whepFailed = true
            }
        } catch (e: Exception) {
            loading = false
            whepPlayer.stop()
            whepFailed = true
            error = ""
        }
    }

    LaunchedEffect(whepFailed) {
        if (whepFailed) {
            whepPlayer.stop()
            hlsMode = true
        }
    }

    LaunchedEffect(hlsMode, mediaUrl, hlsReloadSeq) {
        if (!hlsMode) {
            runCatching { player.stop() }
            return@LaunchedEffect
        }
        val url = mediaUrl
        if (url.isNullOrBlank()) {
            loading = false
            if (error.isBlank()) error = "暂时无法播放"
            return@LaunchedEffect
        }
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

    Column(
        Modifier.fillMaxSize().graphicsLayer {
            translationX = giftFx.shakeX
            translationY = giftFx.shakeY
        },
    ) {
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
                    text = "👀 $viewerCount  ·  ${if (liveStatus == "active") "直播中" else liveStatus.ifBlank { "加载中" }}" +
                        if (room?.isPaid == true) "  ·  💰${room?.pricePerMinCoins}币/分钟" else "",
                    color = AppMuted,
                    fontSize = 11.sp,
                )
            }
        }

        // 房间公告（旧版同一位置）
        val announcement = room?.announcement.orEmpty()
        if (announcement.isNotBlank()) {
            Text(
                text = "📢 $announcement",
                color = Color(0xFFFBBF24),
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 2.dp)
                    .background(Color(0x22FBBF24), RoundedCornerShape(8.dp))
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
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
            // 连麦中的本地小窗（自己推流的预览）
            micPreviewRenderer?.let { r ->
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(8.dp)
                        .width(96.dp)
                        .height(72.dp)
                        .background(Color(0xFF0B0F17), RoundedCornerShape(8.dp)),
                ) {
                    AndroidView(factory = { r }, modifier = Modifier.fillMaxSize())
                }
            }
            trialDeadlineMs?.let { deadline ->
                TrialBadge(
                    deadlineMs = deadline,
                    modifier = Modifier.align(Alignment.TopStart).padding(start = 10.dp, top = 10.dp),
                )
            }
            if (error.isNotBlank() && !blocked) {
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
            val pw = paywallKind
            if (pw != null) {
                PaywallOverlay(
                    kind = pw,
                    vipPackages = vipPackages,
                    vipPriceCoins = vipPriceCoins,
                    vipDurationHours = vipDurationHours,
                    pricePerMinCoins = room?.pricePerMinCoins ?: 0,
                    busy = payBusy,
                    message = payMsg,
                    onPurchase = { idx ->
                        if (payBusy) return@PaywallOverlay
                        payBusy = true
                        payMsg = ""
                        scope.launch {
                            try {
                                vm.api.purchaseVip(idx)
                                payMsg = "会员已开通"
                                val vip = runCatching { vm.api.vipStatus() }.getOrNull()
                                if (vip != null) {
                                    vipPackages = vip.packages
                                    vipPriceCoins = vip.priceCoins
                                    vipDurationHours = vip.durationHours
                                }
                                blocked = false
                                paywallKind = null
                                reloadPlayback()
                            } catch (e: Exception) {
                                payMsg = vm.humanError(e)
                            } finally {
                                payBusy = false
                            }
                        }
                    },
                    onRecharge = {
                        paywallKind = null
                        blocked = false
                        vm.openRecharge()
                    },
                    onExit = { vm.goHome() },
                )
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

        // 私密通话缩小后：房间内保留一条「返回通话 / 挂断」状态条（旧版 RN 同款交互）
        val myActiveCall = pvView?.myCall?.takeIf { it.status == "active" }
        if (myActiveCall != null && !pvCallVisible && room?.roomType != "redirect") {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp)
                    .background(Color(0x22FBBF24), RoundedCornerShape(10.dp))
                    .padding(start = 10.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    "📞 私密通话中",
                    color = Color(0xFFFBBF24),
                    fontSize = 12.sp,
                    modifier = Modifier.weight(1f),
                )
                TextButton(
                    onClick = {
                        pvOpen = false
                        pvCallVisible = true
                    },
                ) { Text("返回通话", color = Color.White, fontSize = 12.sp) }
                TextButton(
                    onClick = {
                        if (!pvBusy) {
                            pvBusy = true
                            scope.launch {
                                try {
                                    vm.api.pvEnd(myActiveCall.callId)
                                    pvVersion++
                                    pvCallVisible = false
                                } catch (e: Exception) {
                                    pvError = vm.humanError(e)
                                } finally {
                                    pvBusy = false
                                }
                            }
                        }
                    },
                    enabled = !pvBusy,
                ) { Text("挂断", color = Color(0xFFFF8A8A), fontSize = 12.sp) }
            }
        }

        // 主播/观众功能入口：连麦、私密通话
        if (room?.roomType != "redirect") {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "互动",
                    color = AppMuted,
                    fontSize = 11.sp,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = { micOpen = true }, enabled = !blocked) {
                    val pending = micInfo?.pending?.size ?: 0
                    Text(
                        if (pending > 0) "🎙️ 连麦($pending)" else "🎙️ 连麦",
                        color = if (blocked) AppMuted else BrandBlue,
                        fontSize = 12.sp,
                    )
                }
                TextButton(onClick = { pvOpen = true }, enabled = !blocked) {
                    val pending = pvView?.ownerPending?.size ?: 0
                    Text(
                        if (pending > 0) "📞 通话($pending)" else "📞 私密通话",
                        color = if (blocked) AppMuted else Color(0xFFFBBF24),
                        fontSize = 12.sp,
                    )
                }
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
                val canModerate = room?.canModerate == true || me?.id == room?.ownerId
                if (msg.entry) {
                    val tier = msg.effectTier
                    val bg = when (tier) {
                        1 -> Color(0x33C0C0C0)
                        2, 3 -> Color(0x33F59E0B)
                        else -> Color.Transparent
                    }
                    val badge = when (tier) {
                        1 -> "🥈 "
                        2 -> "✨ "
                        3 -> "👑 "
                        else -> ""
                    }
                    Text(
                        text = "$badge${msg.levelBadge} ${msg.name} 进入直播间",
                        color = when (tier) { 2, 3 -> Color(0xFFFBBF24); 1 -> Color(0xFFE2E8F0); else -> AppMuted },
                        fontSize = 12.sp,
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(bg, RoundedCornerShape(8.dp))
                            .padding(horizontal = 8.dp, vertical = 4.dp),
                    )
                } else {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .let { m ->
                                if (canModerate && msg.userId != null) {
                                    m.then(
                                        Modifier.clickable {
                                            modTarget = msg
                                            modMsg = ""
                                        },
                                    )
                                } else m
                            },
                    ) {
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
            currencyName = currencyName,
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
            serverUrl = vm.api.serverUrl,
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
                            vm.showMessage("抢到 $amount $currencyName")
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
    if (micOpen) {
        val isOwner = room?.roomType != "redirect" && (me?.id == room?.ownerId)
        MicPanel(
            roomType = room?.roomType ?: "normal",
            info = micInfo,
            isOwner = isOwner,
            busy = micBusy,
            error = micError,
            onDismiss = { if (!micBusy) micOpen = false },
            onApply = {
                if (!micBusy) {
                    micBusy = true
                    micError = ""
                    scope.launch {
                        try {
                            vm.api.micApply(roomId)
                            micVersion++
                        } catch (e: Exception) {
                            micError = vm.humanError(e)
                        } finally {
                            micBusy = false
                        }
                    }
                }
            },
            onEnd = { appId ->
                if (!micBusy) {
                    micBusy = true
                    micError = ""
                    scope.launch {
                        try {
                            vm.api.micEnd(appId)
                            micVersion++
                        } catch (e: Exception) {
                            micError = vm.humanError(e)
                        } finally {
                            micBusy = false
                        }
                    }
                }
            },
            onApprove = { appId, ok ->
                if (!micBusy) {
                    micBusy = true
                    micError = ""
                    scope.launch {
                        try {
                            vm.api.micApprove(appId, ok)
                            micVersion++
                        } catch (e: Exception) {
                            micError = vm.humanError(e)
                        } finally {
                            micBusy = false
                        }
                    }
                }
            },
        )
    }

    if (pvOpen) {
        val isOwner = room?.roomType != "redirect" && me?.id == room?.ownerId
        PvPanel(
            view = pvView,
            isOwner = isOwner,
            roomType = room?.roomType ?: "normal",
            busy = pvBusy,
            error = pvError,
            onDismiss = { if (!pvBusy) pvOpen = false },
            onApply = { idx ->
                if (!pvBusy) {
                    pvBusy = true
                    pvError = ""
                    scope.launch {
                        try {
                            vm.api.pvApply(roomId, idx)
                            pvVersion++
                        } catch (e: Exception) {
                            pvError = vm.humanError(e)
                        } finally {
                            pvBusy = false
                        }
                    }
                }
            },
            onApprove = { callId, ok ->
                if (!pvBusy) {
                    pvBusy = true
                    pvError = ""
                    scope.launch {
                        try {
                            if (ok) vm.api.pvApprove(callId) else vm.api.pvReject(callId)
                            pvVersion++
                        } catch (e: Exception) {
                            pvError = vm.humanError(e)
                        } finally {
                            pvBusy = false
                        }
                    }
                }
            },
            onEnd = { callId ->
                if (!pvBusy) {
                    pvBusy = true
                    pvError = ""
                    scope.launch {
                        try {
                            vm.api.pvEnd(callId)
                            pvVersion++
                        } catch (e: Exception) {
                            pvError = vm.humanError(e)
                        } finally {
                            pvBusy = false
                        }
                    }
                }
            },
            onOpenCall = {
                pvOpen = false
                pvCallVisible = true
            },
        )
    }

    // 私密通话全屏页（接通后可从面板/状态条进入）
    // 礼物全屏特效（旧版 RN 六档迁移；在私密通话页下面，通话时不会挡住通话界面）
    GiftFxOverlay(
        state = giftFx,
        serverUrl = vm.api.serverUrl,
        bannerTopFraction = 0.45f,
    )

    if (pvView != null) {
        val isOwner = me?.id == room?.ownerId
        val active = if (isOwner) pvView?.ownerActive != null else pvView?.myCall?.status == "active"
        if (active) {
            // 缩小只是隐藏界面，推流/拉流继续（CallScreen 内部收成 1dp）
            CallScreen(
                vm = vm,
                view = pvView!!,
                isOwner = isOwner,
                onHangup = {
                    pvCallVisible = false
                    pvVersion++
                },
                onMinimize = { pvCallVisible = false },
                minimized = !pvCallVisible,
            )
        } else {
            pvCallVisible = false
        }
    }

    // 房管操作弹窗（点弹幕）
    modTarget?.let { target ->
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { if (!modBusy) modTarget = null },
            title = { Text("管理 ${target.name}") },
            text = {
                Column {
                    Text("禁言后对方不能在本房间发弹幕（只影响这个直播间）", color = AppMuted, fontSize = 12.sp)
                    Text("选择禁言时长：", color = AppText, fontSize = 13.sp, modifier = Modifier.padding(top = 8.dp))
                    Row(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("10分钟" to 600, "1小时" to 3600, "本场" to -1, "永久" to 0).forEach { (label, sec) ->
                            TextButton(
                                onClick = {
                                    if (!modBusy) {
                                        modBusy = true
                                        modMsg = ""
                                        scope.launch {
                                            try {
                                                vm.api.moderationMute(roomId, target.userId, target.guestId, sec)
                                                vm.showMessage("✅ 已禁言 ${target.name}（$label）")
                                                modTarget = null
                                            } catch (e: Exception) {
                                                modMsg = vm.humanError(e)
                                            } finally {
                                                modBusy = false
                                            }
                                        }
                                    }
                                },
                                enabled = !modBusy,
                            ) { Text("🔇 $label", color = Color(0xFFFBBF24), fontSize = 11.sp) }
                        }
                    }
                    if (modMsg.isNotBlank()) Text(modMsg, color = Color(0xFFFF8A8A), fontSize = 12.sp)
                    Row(modifier = Modifier.fillMaxWidth().padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(
                            onClick = {
                                if (!modBusy) {
                                    modBusy = true
                                    modMsg = ""
                                    scope.launch {
                                        try {
                                            vm.api.moderationKick(roomId, target.userId, target.guestId)
                                            vm.showMessage("已移出 ${target.name}")
                                            modTarget = null
                                        } catch (e: Exception) {
                                            modMsg = vm.humanError(e)
                                        } finally {
                                            modBusy = false
                                        }
                                    }
                                }
                            },
                            enabled = !modBusy,
                        ) { Text("移出直播间", color = Color(0xFFFF8A8A)) }
                        TextButton(
                            onClick = {
                                if (!modBusy) {
                                    modBusy = true
                                    modMsg = ""
                                    scope.launch {
                                        try {
                                            vm.api.moderationBlacklist(roomId, target.userId, target.guestId)
                                            vm.showMessage("已拉黑 ${target.name}")
                                            modTarget = null
                                        } catch (e: Exception) {
                                            modMsg = vm.humanError(e)
                                        } finally {
                                            modBusy = false
                                        }
                                    }
                                }
                            },
                            enabled = !modBusy,
                        ) { Text("拉黑", color = Color(0xFFFF6B6B)) }
                    }
                }
            },
            confirmButton = {},
            dismissButton = { TextButton(onClick = { modTarget = null }, enabled = !modBusy) { Text("关闭", color = AppMuted) } },
        )
    }
}

@Composable
private fun TrialBadge(deadlineMs: Long, modifier: Modifier = Modifier) {
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(deadlineMs) {
        while (true) {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }
    val remaining = ((deadlineMs - now) / 1000L).coerceAtLeast(0L).toInt()
    val m = remaining / 60
    val s = remaining % 60
    Surface(
        color = if (remaining <= 30) Color(0xCCB91C1C) else Color(0x99000000),
        shape = RoundedCornerShape(20.dp),
        modifier = modifier,
    ) {
        Text(
            text = if (remaining > 0) "试看剩余 %02d:%02d".format(m, s) else "试看即将结束",
            color = Color.White,
            fontSize = 11.sp,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
        )
    }
}

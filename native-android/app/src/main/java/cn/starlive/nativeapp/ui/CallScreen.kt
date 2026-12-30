package cn.starlive.nativeapp.ui

import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.PvCallView
import cn.starlive.nativeapp.rtc.NativePublisher
import cn.starlive.nativeapp.rtc.RtcEnvironment
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.webrtc.SurfaceViewRenderer

/**
 * 私密通话页（对齐旧版 CallScreen）：对方画面全屏 + 自己小窗 + 剩余时间 + 麦克风/摄像头/挂断/缩小。
 * 推流：发起者推 pv_<id>（whipUrl），主播推 pvo_<id>（ownerWhipUrl）；观看对方用 WHEP（带通话级 sid）。
 * 通话期间加 FLAG_SECURE，防止系统录屏/截屏。
 */
@Composable
fun CallScreen(
    vm: AppViewModel,
    view: PvCallView,
    isOwner: Boolean,
    onHangup: () -> Unit,
    onMinimize: () -> Unit,
    /** 主播开播中进入通话时复用直播的 NativePublisher（同一摄像头不能开两次） */
    sharedPublisher: NativePublisher? = null,
    /** 缩小到后台：保持推流/拉流不断，只把界面收成 1dp（避免重新开摄像头 / 断音） */
    minimized: Boolean = false,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val me by vm.user.collectAsState()
    val call = if (isOwner) view.ownerActive else view.myCall
    val minutes = if (isOwner) view.ownerActive?.minutes ?: 0 else view.myCall?.minutes ?: 0
    val expiresAt = if (isOwner) view.ownerActive?.expiresAt ?: 0L else view.myCall?.expiresAt ?: 0L
    val callId = if (isOwner) view.ownerActive?.id.orEmpty() else view.myCall?.callId.orEmpty()
    val peerName = if (isOwner) view.ownerActive?.userName.orEmpty() else "主播"
    val peerWhep = if (isOwner) view.ownerActive?.whepUrl else view.myCall?.peerWhepUrl
    val peerPlayback = if (isOwner) view.ownerActive?.playbackUrl else view.myCall?.peerPlaybackUrl
    val myWhip = if (isOwner) view.ownerActive?.ownerWhipUrl else view.myCall?.whipUrl
    val myPlayback = if (isOwner) view.ownerActive?.ownerPlaybackUrl else view.myCall?.playbackUrl
    val sid = if (isOwner) view.ownerActive?.sid else view.myCall?.sid

    var micOn by remember { mutableStateOf(true) }
    var cameraOn by remember { mutableStateOf(true) }
    var confirmHangup by remember { mutableStateOf(false) }
    var left by remember { mutableIntStateOf(0) }
    var error by remember { mutableStateOf("") }
    var peerConnected by remember { mutableStateOf(false) }
    val mainHandler = remember { Handler(Looper.getMainLooper()) }

    val ownPublisher = remember(sharedPublisher) {
        if (sharedPublisher == null) {
            NativePublisher(
                context = context,
                api = vm.api,
                onConnection = {},
                onError = { error = it },
            )
        } else {
            null
        }
    }
    val publisher: NativePublisher? = sharedPublisher ?: ownPublisher
    val selfRenderer = remember {
        RtcEnvironment.ensure(context)
        SurfaceViewRenderer(context).apply {
            init(RtcEnvironment.eglBase.eglBaseContext, null)
            setEnableHardwareScaler(true)
            setMirror(true)
        }
    }
    val whepPlayer = remember {
        cn.starlive.nativeapp.rtc.WhepPlayer(
            context = context,
            api = vm.api,
            onFailed = {
                mainHandler.post {
                    peerConnected = false
                    error = "对方画面连接失败，正在重试…"
                }
            },
            onConnected = { mainHandler.post { peerConnected = true } },
        )
    }
    val peerRenderer = remember {
        RtcEnvironment.ensure(context)
        SurfaceViewRenderer(context).apply {
            init(RtcEnvironment.eglBase.eglBaseContext, null)
            setEnableHardwareScaler(true)
            setMirror(false)
        }
    }

    // 防录屏
    DisposableEffect(Unit) {
        val activity = context as? android.app.Activity
        runCatching { activity?.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE) }
        onDispose { runCatching { activity?.window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE) } }
    }

    // 推流：自己这一路（主播复用开播推流的轨道，由 BroadcastScreen 管 pvo 第二路）
    LaunchedEffect(myWhip, callId, sharedPublisher) {
        if (sharedPublisher != null) return@LaunchedEffect
        if (myWhip.isNullOrBlank()) return@LaunchedEffect
        val config = cn.starlive.nativeapp.beauty.BeautyState.load(vm.prefs).toConfig()
        runCatching { ownPublisher?.startWithUrl(myWhip, selfRenderer, config) }
            .onFailure { error = it.message ?: "私密通话推流失败" }
    }
    // 主播：把自己小窗挂到直播的同一个视频轨道上
    DisposableEffect(sharedPublisher, selfRenderer) {
        if (sharedPublisher != null) sharedPublisher.attachRenderer(selfRenderer)
        onDispose {
            if (sharedPublisher != null) sharedPublisher.detachRenderer(selfRenderer)
        }
    }

    // 观看对方：WHEP 重试。接通瞬间对方可能还没开始推流（常见于主播先同意、观众端随后才起推流），
    // 只试一次会永久黑屏；这里持续重试并在真正连上后清掉提示。
    LaunchedEffect(peerWhep, callId) {
        if (peerWhep.isNullOrBlank()) return@LaunchedEffect
        var lastErr = ""
        for (attempt in 1..15) {
            peerConnected = false
            val started = runCatching { whepPlayer.start(peerWhep, peerRenderer) }
                .onFailure { lastErr = it.message ?: "对方画面连接失败" }
                .isSuccess
            if (started) {
                var waited = 0
                while (waited < 4000) {
                    if (peerConnected) {
                        error = ""
                        return@LaunchedEffect
                    }
                    delay(200)
                    waited += 200
                }
            }
            if (attempt < 15) {
                error = "对方画面连接中…（$attempt/15）"
                delay(1500)
            }
        }
        error = lastErr.ifBlank { "对方画面连接失败" }
    }

    // 倒计时
    LaunchedEffect(expiresAt) {
        while (true) {
            left = if (expiresAt > 0) ((expiresAt - System.currentTimeMillis()) / 1000L).toInt().coerceAtLeast(0) else 0
            if (expiresAt > 0 && left <= 0) break
            delay(1000)
        }
    }
    LaunchedEffect(left, expiresAt) {
        if (expiresAt > 0 && left <= 0) onHangup()
    }

    DisposableEffect(Unit) {
        onDispose {
            runCatching { ownPublisher?.stop() }
            runCatching { whepPlayer.stop() }
            runCatching { selfRenderer.release() }
            runCatching { peerRenderer.release() }
        }
    }

    // 返回键 = 缩小，不挂断
    if (!minimized) BackHandler { onMinimize() }

    Box(
        modifier = if (minimized) {
            Modifier.size(1.dp)
        } else {
            Modifier.fillMaxSize().background(Color.Black)
        },
    ) {
        // 对方画面
        if (!peerWhep.isNullOrBlank()) {
            AndroidView(factory = { peerRenderer }, modifier = Modifier.fillMaxSize())
        } else {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text("等待对方画面…", color = Color(0xFF94A3B8), fontSize = 14.sp)
            }
        }
        if (!peerWhep.isNullOrBlank() && !peerConnected) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    CircularProgressIndicator(color = Color.White, modifier = Modifier.size(26.dp), strokeWidth = 2.dp)
                    Text(
                        "对方画面连接中…",
                        color = Color(0xFFCBD5E1),
                        fontSize = 12.sp,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                }
            }
        }

        // 顶部：对方昵称 + 剩余时间
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("🔒", fontSize = 14.sp)
            Text(
                text = peerName.ifBlank { "私密通话" },
                color = Color.White,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f).padding(start = 6.dp),
            )
            Text(
                text = if (expiresAt > 0) "剩余 %02d:%02d / %d 分钟".format(left / 60, left % 60, minutes) else "",
                color = if (left <= 60) Color(0xFFFF6B6B) else Color(0xFFFBBF24),
                fontSize = 13.sp,
            )
        }

        // 自己小窗
        Box(
            modifier = Modifier
                .align(Alignment.TopEnd)
                .padding(top = 56.dp, end = 14.dp)
                .size(112.dp, 84.dp)
                .background(Color(0xFF1C1C1E), RoundedCornerShape(12.dp)),
        ) {
            if (cameraOn) {
                AndroidView(factory = { selfRenderer }, modifier = Modifier.fillMaxSize())
            } else {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("摄像头已关闭", color = Color(0xFF94A3B8), fontSize = 11.sp)
                }
            }
        }

        // 底部按钮
        Row(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 20.dp),
            horizontalArrangement = Arrangement.SpaceEvenly,
        ) {
            Button(
                onClick = {
                    micOn = !micOn
                    publisher?.setAudioEnabled(micOn)
                },
                colors = ButtonDefaults.buttonColors(containerColor = if (micOn) Color(0xFF1E293B) else Color(0xFF7F1D1D)),
                shape = RoundedCornerShape(16.dp),
            ) { Text(if (micOn) "🎤 麦克风开" else "🔇 麦克风关", color = Color.White, fontSize = 12.sp) }
            Button(
                onClick = {
                    cameraOn = !cameraOn
                    publisher?.setVideoEnabled(cameraOn)
                },
                colors = ButtonDefaults.buttonColors(containerColor = if (cameraOn) Color(0xFF1E293B) else Color(0xFF7F1D1D)),
                shape = RoundedCornerShape(16.dp),
            ) { Text(if (cameraOn) "📷 摄像头开" else "🚫 摄像头关", color = Color.White, fontSize = 12.sp) }
            Button(
                onClick = {
                    if (confirmHangup) {
                        scope.launch {
                            runCatching { vm.api.pvEnd(callId) }
                            onHangup()
                        }
                    } else {
                        confirmHangup = true
                    }
                },
                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
                shape = RoundedCornerShape(16.dp),
            ) { Text(if (confirmHangup) "确认挂断" else "📞 挂断", color = Color.White, fontSize = 12.sp) }
            Button(
                onClick = onMinimize,
                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1E293B)),
                shape = RoundedCornerShape(16.dp),
            ) { Text("⤡ 缩小", color = Color.White, fontSize = 12.sp) }
        }

        if (error.isNotBlank()) {
            Text(
                text = error,
                color = Color.White,
                fontSize = 12.sp,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(bottom = 96.dp, start = 20.dp, end = 20.dp)
                    .background(Color(0xCC000000), RoundedCornerShape(10.dp))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }
    }
}

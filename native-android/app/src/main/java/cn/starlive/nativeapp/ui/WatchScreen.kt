package cn.starlive.nativeapp.ui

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
import cn.starlive.nativeapp.data.Room
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun WatchScreen(vm: AppViewModel, roomId: String) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val player = remember {
        ExoPlayer.Builder(context).build().apply { playWhenReady = true }
    }
    var room by remember { mutableStateOf<Room?>(null) }
    var playSid by remember { mutableStateOf<String?>(null) }
    var mediaUrl by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf("") }
    var blocked by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var messages by remember { mutableStateOf<List<Danmaku>>(emptyList()) }
    var chatText by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var liveStatus by remember { mutableStateOf("") }
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()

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

    LaunchedEffect(roomId) {
        try {
            val loaded = vm.api.getRoom(roomId)
            room = loaded
            playSid = loaded.playSid
            liveStatus = loaded.status
            mediaUrl = vm.api.playbackUrlFor(loaded, loaded.playSid)
            if (mediaUrl == null) error = "该直播间没有可播放地址"
            loading = false

            while (true) {
                if (!blocked) {
                    runCatching { vm.api.roomHeartbeat(roomId) }
                    val auth = vm.api.watchHeartbeat(roomId, playSid)
                    if (auth.denied) {
                        blocked = true
                        player.stop()
                        error = when (auth.deniedReason) {
                            "insufficient_balance" -> "余额不足，无法继续观看"
                            "site_trial_expired" -> "全站试看已结束"
                            else -> "试看已结束或余额不足"
                        }
                    } else {
                        if (!auth.playSid.isNullOrBlank() && auth.playSid != playSid) {
                            playSid = auth.playSid
                            mediaUrl = vm.api.playbackUrlFor(loaded, playSid)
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

    LaunchedEffect(mediaUrl) {
        val url = mediaUrl
        if (url.isNullOrBlank()) return@LaunchedEffect
        runCatching {
            player.setMediaItem(MediaItem.fromUri(url))
            player.prepare()
            player.play()
        }
    }

    LaunchedEffect(messages.size) {
        if (messages.isNotEmpty()) {
            runCatching { listState.animateScrollToItem(messages.size - 1) }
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
                    text = "👀 ${room?.viewerCount ?: 0}  ·  ${if (liveStatus == "active") "直播中" else liveStatus.ifBlank { "加载中" }}",
                    color = AppMuted,
                    fontSize = 11.sp,
                )
            }
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(250.dp)
                .background(Color.Black),
            contentAlignment = Alignment.Center,
        ) {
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
            if (loading) {
                CircularProgressIndicator(color = BrandRed)
            }
            if (error.isNotBlank()) {
                Surface(
                    color = Color(0xAA000000),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.padding(16.dp),
                ) {
                    Text(
                        text = error,
                        color = Color(0xFFFFC9CC),
                        fontSize = 12.sp,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                    )
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = if (blocked) "已暂停（付费/试看限制）" else if (room?.isPaid == true) "付费直播 ${room?.pricePerMinCoins} 币/分钟" else "弹幕",
                color = AppMuted,
                fontSize = 11.sp,
            )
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
}

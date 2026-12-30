package cn.starlive.nativeapp.ui

import android.graphics.BitmapFactory
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.ApiException
import cn.starlive.nativeapp.data.VodCard
import cn.starlive.nativeapp.data.VodTag
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.HttpURLConnection
import java.net.URL
import androidx.compose.foundation.Image

@Composable
fun VodScreen(vm: AppViewModel, onGoMe: () -> Unit = { vm.openMe() }) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val player = remember { ExoPlayer.Builder(context).build().apply { playWhenReady = true } }

    var tags by remember { mutableStateOf<List<VodTag>>(emptyList()) }
    var selectedTag by remember { mutableStateOf<String?>(null) }
    var selectedCat by remember { mutableStateOf("") }
    var items by remember { mutableStateOf<List<VodCard>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var listError by remember { mutableStateOf("") }
    var playingUrl by remember { mutableStateOf<String?>(null) }
    var playingName by remember { mutableStateOf("") }
    var playError by remember { mutableStateOf("") }
    var playBusy by remember { mutableStateOf(false) }
    var playAttempt by remember { mutableIntStateOf(0) }
    var reloadSeq by remember { mutableIntStateOf(0) }

    BackHandler {
        if (playingUrl != null) {
            playingUrl = null
            playError = ""
        } else {
            vm.goHome()
        }
    }

    DisposableEffect(player) {
        val listener = object : Player.Listener {
            override fun onPlayerError(err: PlaybackException) {
                playError = "播放出错，请稍后重试"
            }
        }
        player.addListener(listener)
        onDispose {
            player.removeListener(listener)
            player.release()
        }
    }

    LaunchedEffect(Unit) {
        runCatching { vm.api.vodTags() }.onSuccess { tags = it }
    }

    LaunchedEffect(selectedTag, reloadSeq) {
        loading = true
        listError = ""
        try {
            items = vm.api.vodList(selectedTag)
            if (selectedCat.isNotBlank() && items.none { it.category == selectedCat }) selectedCat = ""
        } catch (e: ApiException) {
            if (e.code == 401) {
                vm.logout()
                return@LaunchedEffect
            }
            listError = e.message ?: "影视列表加载失败"
        } catch (e: Exception) {
            listError = vm.humanError(e)
        } finally {
            loading = false
        }
    }

    LaunchedEffect(playingUrl, playAttempt) {
        val url = playingUrl
        if (url.isNullOrBlank()) {
            runCatching { player.stop() }
            return@LaunchedEffect
        }
        playError = ""
        runCatching {
            player.stop()
            player.setMediaItem(MediaItem.fromUri(Uri.parse(url)))
            player.prepare()
            player.play()
        }
    }

    fun openVod(item: VodCard) {
        if (playBusy) return
        scope.launch {
            playBusy = true
            playError = ""
            try {
                val url = vm.api.vodPlayUrl(item.id)
                playingName = item.name
                playingUrl = url
                playAttempt = 0
            } catch (e: ApiException) {
                if (e.code == 401) {
                    vm.logout()
                } else {
                    playError = e.message ?: "播放地址获取失败"
                }
            } catch (e: Exception) {
                playError = vm.humanError(e)
            } finally {
                playBusy = false
            }
        }
    }

    Column(Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = {
                if (playingUrl != null) {
                    playingUrl = null
                    playError = ""
                } else {
                    vm.goHome()
                }
            }) {
                Text("‹ 返回", color = AppText)
            }
            Text(
                text = if (playingUrl != null) playingName.ifBlank { "影视播放" } else "影视",
                color = AppText,
                fontSize = 18.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (playingUrl != null) {
                Text("会员专享", color = BrandBlue, fontSize = 11.sp, modifier = Modifier.padding(end = 10.dp))
            }
        }

        if (playingUrl != null) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(260.dp)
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
                if (playError.isNotBlank()) {
                    Surface(color = Color(0xAA000000), shape = RoundedCornerShape(10.dp)) {
                        Column(
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Text(playError, color = Color(0xFFFFC9CC), fontSize = 12.sp)
                            TextButton(onClick = {
                                playingUrl?.let { playAttempt += 1 }
                            }) {
                                Text("重试", color = BrandBlue, fontSize = 12.sp)
                            }
                        }
                    }
                }
            }
            Text(
                text = playingName,
                color = AppText,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
            )
        } else {
            if (playError.isNotBlank()) {
                Surface(
                    color = Color(0xFF3B1F25),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            playError,
                            color = Color(0xFFFFC9CC),
                            fontSize = 12.sp,
                            modifier = Modifier.weight(1f),
                        )
                        if (playError.contains("会员")) {
                            TextButton(onClick = onGoMe) {
                                Text("去开通", color = BrandBlue, fontSize = 12.sp)
                            }
                        }
                    }
                }
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TagButton("全部", selectedTag == null) { selectedTag = null }
                tags.forEach { t ->
                    TagButton(t.name, selectedTag == t.id) { selectedTag = t.id }
                }
            }

            // 分类筛选（旧版同款：基于当前列表的本地分类 chip，与标签是「且」的关系）
            val cats = items.map { it.category }.filter { it.isNotBlank() }.distinct()
            if (cats.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 12.dp, vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TagButton("全部", selectedCat.isBlank()) { selectedCat = "" }
                    cats.forEach { c ->
                        TagButton(c, selectedCat == c) { selectedCat = c }
                    }
                }
            }
            val shownItems = if (selectedCat.isBlank()) items else items.filter { it.category == selectedCat }

            if (loading) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = BrandRed)
                }
            } else if (listError.isNotBlank()) {
                Column(
                    modifier = Modifier.fillMaxSize().padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Spacer(Modifier.height(80.dp))
                    Text(listError, color = Color(0xFFFFC9CC), fontSize = 13.sp)
                    Spacer(Modifier.height(10.dp))
                    TextButton(onClick = { reloadSeq += 1 }) {
                        Text("重试", color = BrandBlue)
                    }
                }
            } else if (shownItems.isEmpty()) {
                Column(
                    modifier = Modifier.fillMaxSize(),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Spacer(Modifier.height(110.dp))
                    Text("这个标签下还没有视频", color = AppMuted, fontSize = 13.sp)
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(
                        start = 12.dp, end = 12.dp, top = 10.dp, bottom = 24.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(shownItems, key = { it.id }) { item ->
                        VodCardRow(item = item, baseUrl = vm.api.serverUrl) { openVod(item) }
                    }
                }
            }
        }
    }
}

@Composable
private fun TagButton(text: String, selected: Boolean, onClick: () -> Unit) {
    TextButton(
        onClick = onClick,
        colors = ButtonDefaults.textButtonColors(
            containerColor = if (selected) BrandRed else AppSurface,
            contentColor = if (selected) Color.White else AppMuted,
        ),
        shape = RoundedCornerShape(18.dp),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 14.dp, vertical = 2.dp),
    ) {
        Text(text, fontSize = 12.sp)
    }
}

@Composable
private fun VodCardRow(item: VodCard, baseUrl: String, onClick: () -> Unit) {
    Card(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = AppSurface),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .width(128.dp)
                    .height(78.dp)
                    .background(
                        Brush.linearGradient(listOf(Color(0xFF24344D), Color(0xFF3B1F25))),
                        RoundedCornerShape(10.dp),
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Text("🎬", fontSize = 26.sp)
                item.cover?.let { cover ->
                    val url = if (cover.startsWith("/")) baseUrl.trimEnd('/') + cover else cover
                    RemoteCover(url = url, modifier = Modifier.fillMaxSize())
                }
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    item.name,
                    color = AppText,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(7.dp))
                Text(
                    text = buildString {
                        if (item.category.isNotBlank()) append(item.category)
                        if (item.playCount > 0) {
                            if (isNotEmpty()) append("  ·  ")
                            append(item.playCount).append(" 次播放")
                        }
                    }.ifBlank { "影视点播" },
                    color = AppMuted,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun RemoteCover(url: String, modifier: Modifier = Modifier) {
    var bitmap by remember(url) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(url) {
        bitmap = withContext(Dispatchers.IO) {
            runCatching {
                val conn = URL(url).openConnection() as HttpURLConnection
                conn.connectTimeout = 8000
                conn.readTimeout = 12000
                conn.instanceFollowRedirects = true
                conn.inputStream.use { BitmapFactory.decodeStream(it)?.asImageBitmap() }
            }.getOrNull()
        }
    }
    bitmap?.let {
        Image(
            bitmap = it,
            contentDescription = "视频封面",
            contentScale = ContentScale.Crop,
            modifier = modifier,
        )
    }
}

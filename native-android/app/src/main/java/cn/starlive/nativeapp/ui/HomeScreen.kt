package cn.starlive.nativeapp.ui

import androidx.compose.foundation.Image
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
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.Room
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

@Composable
fun HomeScreen(vm: AppViewModel) {
    val rooms by vm.rooms.collectAsStateWithLifecycle()
    val user by vm.user.collectAsStateWithLifecycle()
    var permOpen by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    var searchLoading by remember { mutableStateOf(false) }
    var searchError by remember { mutableStateOf("") }
    var pickTag by remember { mutableStateOf("") }

    LaunchedEffect(Unit) {
        while (true) {
            vm.refreshRooms()
            vm.refreshFeatures()
            delay(8000)
        }
    }

    // 搜索（防抖 400ms）：有搜索词时走 /room/list?q=，清空后回到广场
    LaunchedEffect(query) {
        if (query.isBlank()) {
            if (searching) {
                searching = false
                vm.refreshRooms()
            }
            return@LaunchedEffect
        }
        delay(400)
        searching = true
        searchLoading = true
        searchError = ""
        try {
            vm.setRooms(vm.api.roomList(query.trim()))
        } catch (e: Exception) {
            searchError = vm.humanError(e)
        } finally {
            searchLoading = false
        }
    }

    val liveRooms = rooms.sortedByDescending { it.viewerCount }
    val tags = rooms.flatMap { it.tags }.distinct().take(8)
    val shownRooms = if (pickTag.isBlank()) liveRooms else liveRooms.filter { it.tags.contains(pickTag) }

    Column(Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    text = "🍉 大西瓜直播",
                    color = BrandRed,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    text = user?.let { it.name.ifBlank { it.username } }.orEmpty(),
                    color = AppMuted,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            // 管理员在 App 端只读：不展示开播按钮（超管恒有权限，但 App 不开播）
            if (user?.canBroadcast == true && user?.isSuperAdmin != true) {
                TextButton(onClick = { vm.openBroadcast() }) {
                    Text("开播", color = Color.White, fontWeight = FontWeight.SemiBold)
                }
            }
        }

        if (user?.canBroadcast != true) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "当前账号暂未开通直播权限，仍可观看直播。",
                    color = Color(0xFFFBBF24),
                    fontSize = 11.sp,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = { permOpen = true }) {
                    Text("申请开播", color = BrandBlue, fontSize = 12.sp)
                }
            }
        }

        // 搜索框
        Surface(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp),
            color = AppSurface,
            shape = RoundedCornerShape(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("🔍", fontSize = 14.sp)
                Spacer(Modifier.width(8.dp))
                Box(modifier = Modifier.weight(1f)) {
                    if (query.isBlank()) {
                        Text("搜索直播间", color = Color(0xFF475569), fontSize = 13.sp)
                    }
                    BasicTextField(
                        value = query,
                        onValueChange = { query = it },
                        singleLine = true,
                        textStyle = TextStyle(color = Color.White, fontSize = 13.sp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (query.isNotBlank()) {
                    TextButton(onClick = { query = "" }) {
                        Text("✕", color = AppMuted, fontSize = 13.sp)
                    }
                }
            }
        }

        // 标签行（导入频道的标签聚合；点击可过滤）
        if (!searching && tags.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Surface(
                    color = if (pickTag.isBlank()) BrandBlue else AppSurface,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.clickable { pickTag = "" },
                ) {
                    Text(
                        text = "全部",
                        color = if (pickTag.isBlank()) Color.White else AppMuted,
                        fontSize = 11.sp,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                    )
                }
                tags.forEach { tag ->
                    Surface(
                        color = if (pickTag == tag) BrandBlue else AppSurface,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.clickable { pickTag = if (pickTag == tag) "" else tag },
                    ) {
                        Text(
                            text = tag,
                            color = if (pickTag == tag) Color.White else AppMuted,
                            fontSize = 11.sp,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                        )
                    }
                }
            }
        }

        if (searchError.isNotBlank()) {
            Text(searchError, color = Color(0xFFFF8A8A), fontSize = 12.sp, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        }

        if (searchLoading) {
            Box(Modifier.fillMaxWidth().padding(top = 30.dp), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = BrandRed, strokeWidth = 2.dp)
            }
        } else if (liveRooms.isEmpty()) {
            Column(
                modifier = Modifier.fillMaxSize(),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Spacer(Modifier.height(120.dp))
                Text(
                    if (query.isNotBlank()) "没有找到「${query}」相关直播间" else "暂时没有直播",
                    color = AppMuted,
                    fontSize = 14.sp,
                )
                Text("点击右上角开播，或稍后刷新", color = AppMuted, fontSize = 11.sp, modifier = Modifier.padding(top = 6.dp))
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(
                    start = 16.dp, end = 16.dp, top = 8.dp, bottom = 28.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                items(shownRooms, key = { it.id }) { room ->
                    RoomCard(room = room, thumbnailUrl = vm.api.roomThumbnailUrl(room.id), onClick = {
                        if (room.isLive) vm.openWatch(room.id)
                        else vm.showMessage("主播还未开播")
                    })
                }
                if (shownRooms.isEmpty()) {
                    item {
                        Text(
                            "该标签下暂时没有直播间",
                            color = AppMuted,
                            fontSize = 13.sp,
                            modifier = Modifier.padding(top = 60.dp).fillMaxWidth(),
                            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                        )
                    }
                }
            }
        }
    }

    if (permOpen) {
        BroadcastPermPanel(vm, onClose = { permOpen = false })
    }
}

@Composable
private fun RoomCard(room: Room, thumbnailUrl: String, onClick: () -> Unit) {
    var thumb by remember(thumbnailUrl) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(thumbnailUrl, room.status) {
        if (!room.isLive) {
            thumb = null
            return@LaunchedEffect
        }
        thumb = withContext(Dispatchers.IO) {
            runCatching {
                val conn = java.net.URL(thumbnailUrl).openConnection() as java.net.HttpURLConnection
                conn.connectTimeout = 5000
                conn.readTimeout = 8000
                conn.inputStream.use { android.graphics.BitmapFactory.decodeStream(it)?.asImageBitmap() }
            }.getOrNull()
        }
    }
    Card(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = AppSurface),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(170.dp)
                .background(
                    Brush.linearGradient(
                        listOf(Color(0xFF1B2A4A), Color(0xFF3A2030), Color(0xFF1A1525)),
                    ),
                ),
        ) {
            thumb?.let { bmp ->
                Image(
                    bitmap = bmp,
                    contentDescription = "直播间封面",
                    modifier = Modifier.fillMaxSize(),
                    contentScale = ContentScale.Crop,
                )
            }
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Brush.verticalGradient(listOf(Color.Transparent, Color(0xCC000000)))),
            )
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(16.dp),
                verticalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (room.roomType == "redirect" && room.tags.isNotEmpty()) {
                        room.tags.take(2).forEach { tag ->
                            Surface(
                                color = Color(0xCC1E293B),
                                shape = RoundedCornerShape(10.dp),
                            ) {
                                Text(
                                    text = tag,
                                    color = Color.White,
                                    fontSize = 11.sp,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                )
                            }
                            Spacer(Modifier.width(6.dp))
                        }
                    } else {
                        StatusPill(live = room.isLive)
                    }
                    Spacer(Modifier.weight(1f))
                    if (room.isPaid) {
                        Surface(
                            color = Color(0xCC000000),
                            shape = RoundedCornerShape(10.dp),
                        ) {
                            Text(
                                text = "💰付费",
                                color = Color(0xFFFBBF24),
                                fontSize = 11.sp,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                            )
                        }
                        Spacer(Modifier.width(6.dp))
                    }
                    Text(
                        text = "👀 ${room.viewerCount}",
                        color = Color.White.copy(alpha = 0.86f),
                        fontSize = 12.sp,
                    )
                }
                Column {
                    Text(
                        text = room.title.ifBlank { "未命名直播间" },
                        color = Color.White,
                        fontSize = 20.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = if (room.isPaid) "付费直播 · ${room.pricePerMinCoins} 币/分钟" else "点击进入直播间",
                        color = Color.White.copy(alpha = 0.72f),
                        fontSize = 12.sp,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                    if (room.announcement.isNotBlank()) {
                        Text(
                            text = room.announcement,
                            color = Color.White.copy(alpha = 0.6f),
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun StatusPill(live: Boolean) {
    Surface(
        color = if (live) Color(0xFFB91C1C) else Color(0xFF334155),
        shape = RoundedCornerShape(12.dp),
    ) {
        Text(
            text = if (live) "● 直播中" else "未开播",
            color = Color.White,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
        )
    }
}

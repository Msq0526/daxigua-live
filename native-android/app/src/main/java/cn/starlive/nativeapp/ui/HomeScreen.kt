package cn.starlive.nativeapp.ui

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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.Room
import kotlinx.coroutines.delay

@Composable
fun HomeScreen(vm: AppViewModel) {
    val rooms by vm.rooms.collectAsStateWithLifecycle()
    val user by vm.user.collectAsStateWithLifecycle()

    LaunchedEffect(Unit) {
        while (true) {
            vm.refreshRooms()
            delay(8000)
        }
    }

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
                    text = user?.let { "${it.name.ifBlank { it.username }} · ${vm.api.serverUrl}" } ?: vm.api.serverUrl,
                    color = AppMuted,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (user?.canBroadcast == true) {
                Button(
                    onClick = { vm.openBroadcast() },
                    colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                    shape = RoundedCornerShape(20.dp),
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                ) {
                    Text("开播", color = Color.White, fontWeight = FontWeight.SemiBold)
                }
            }
            TextButton(onClick = { vm.openMoments() }) {
                Text("瓜圈", color = Color(0xFF4ADE80))
            }
            TextButton(onClick = { vm.openRank() }) {
                Text("排行", color = Color(0xFFFBBF24))
            }
            TextButton(onClick = { vm.openMe() }) {
                Text("我的", color = BrandBlue)
            }
            TextButton(onClick = { vm.logout() }) {
                Text("退出", color = AppMuted)
            }
        }

        if (user?.canBroadcast != true) {
            Text(
                text = "当前账号没有开播权限（管理员/审核在 Web 后台审批）。观众模式仍可看直播。",
                color = Color(0xFFFBBF24),
                fontSize = 11.sp,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }

        Surface(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp)
                .height(52.dp),
            color = AppSurface,
            shape = RoundedCornerShape(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxSize().padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("🔥 正在直播", color = AppText, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                TextButton(onClick = { vm.refreshRooms() }) {
                    Text("刷新", color = BrandBlue, fontSize = 12.sp)
                }
            }
        }

        if (rooms.isEmpty()) {
            Column(
                modifier = Modifier.fillMaxSize(),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Spacer(Modifier.height(120.dp))
                Text("暂时没有直播", color = AppMuted, fontSize = 14.sp)
                Text("点击右上角开播，或稍后刷新", color = AppMuted, fontSize = 11.sp, modifier = Modifier.padding(top = 6.dp))
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(
                    start = 16.dp, end = 16.dp, top = 12.dp, bottom = 28.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                items(rooms, key = { it.id }) { room ->
                    RoomCard(room = room, onClick = {
                        if (room.isLive) vm.openWatch(room.id)
                        else vm.showMessage("主播还未开播")
                    })
                }
            }
        }
    }
}

@Composable
private fun RoomCard(room: Room, onClick: () -> Unit) {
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
                    StatusPill(live = room.isLive)
                    Spacer(Modifier.weight(1f))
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

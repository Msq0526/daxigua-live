package cn.starlive.nativeapp.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import cn.starlive.nativeapp.data.Gift

@Composable
fun GiftPanel(
    gifts: List<Gift>,
    currencyName: String,
    sending: Boolean,
    onDismiss: () -> Unit,
    onSend: (Gift, Int) -> Unit,
    serverUrl: String = "",
) {
    var selected by remember(gifts) { mutableStateOf(gifts.firstOrNull()) }
    var count by remember { mutableIntStateOf(1) }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
            shape = RoundedCornerShape(18.dp),
            color = AppSurface,
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("🎁 送礼物", color = AppText, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                    TextButton(onClick = onDismiss) {
                        Text("关闭", color = AppMuted)
                    }
                }
                if (gifts.isEmpty()) {
                    Text("礼物列表加载中…", color = AppMuted, fontSize = 13.sp, modifier = Modifier.padding(vertical = 24.dp))
                } else {
                    LazyVerticalGrid(
                        columns = GridCells.Fixed(3),
                        modifier = Modifier.fillMaxWidth().height(300.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        items(gifts, key = { it.id }) { gift ->
                            val active = selected?.id == gift.id
                            Surface(
                                modifier = Modifier.clickable { selected = gift },
                                color = if (active) Color(0xFF3B1F25) else AppBg,
                                shape = RoundedCornerShape(12.dp),
                            ) {
                                Column(
                                    modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                ) {
                                    GiftGlyphView(gift = gift, serverUrl = serverUrl)
                                    Text(gift.name, color = AppText, fontSize = 12.sp, maxLines = 1)
                                    Text("${gift.price} $currencyName", color = AppMuted, fontSize = 10.sp)
                                }
                            }
                        }
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("数量", color = AppMuted, fontSize = 12.sp)
                        Spacer(Modifier.width(8.dp))
                        listOf(1, 5, 10, 66).forEach { c ->
                            FilterChip(
                                selected = count == c,
                                onClick = { count = c },
                                label = { Text("×$c", fontSize = 11.sp) },
                                colors = FilterChipDefaults.filterChipColors(
                                    selectedContainerColor = BrandRed,
                                    selectedLabelColor = Color.White,
                                ),
                                modifier = Modifier.padding(end = 4.dp),
                            )
                        }
                    }
                    val gift = selected
                    Text(
                        text = if (gift != null) "合计 ${gift.price * count} $currencyName" else "请选择礼物",
                        color = Color(0xFFFBBF24),
                        fontSize = 12.sp,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                    Button(
                        onClick = { if (gift != null && !sending) onSend(gift, count) },
                        enabled = gift != null && !sending,
                        modifier = Modifier.fillMaxWidth().padding(top = 10.dp).height(46.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                        shape = RoundedCornerShape(14.dp),
                    ) {
                        Text(if (sending) "发送中…" else "立即送出", color = Color.White, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

fun giftEmoji(id: String): String = when (id) {
    "g_heart" -> "❤️"
    "g_rose" -> "🌹"
    "g_beer" -> "🍺"
    "g_kiss" -> "💋"
    "g_bomb" -> "💣"
    "g_car" -> "🏎️"
    "g_fireworks" -> "🎆"
    "g_loveyou" -> "🥰"
    "g_plane" -> "✈️"
    "g_carteam" -> "🚗"
    "g_arrow" -> "🏹"
    "g_carnival" -> "🎪"
    else -> "🎁"
}

/**
 * 礼物图标：服务端配了 icon（图片 URL 或 emoji）就优先用，没有时回退到本地 emoji；
 * 图片加载失败也回退 emoji（对齐旧版 giftIconUri / giftEmoji 的逻辑）。
 */
@Composable
fun GiftGlyphView(gift: Gift, size: Int = 26, serverUrl: String = "") {
    val icon = gift.icon.trim()
    val isUrl = icon.startsWith("http://") || icon.startsWith("https://") || icon.startsWith("/") || icon.startsWith("data:image")
    var failed by remember(icon) { mutableStateOf(false) }
    var bmp by remember(icon) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    val url = when {
        icon.startsWith("http") || icon.startsWith("data:") -> icon
        icon.startsWith("/") && serverUrl.isNotBlank() -> serverUrl.trimEnd('/') + icon
        else -> ""
    }
    androidx.compose.runtime.LaunchedEffect(url, isUrl) {
        if (!isUrl || url.isBlank() || icon.startsWith("data:")) return@LaunchedEffect
        bmp = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            runCatching {
                val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
                conn.connectTimeout = 5000
                conn.readTimeout = 8000
                conn.inputStream.use { android.graphics.BitmapFactory.decodeStream(it)?.asImageBitmap() }
            }.getOrNull()
        }
        if (bmp == null) failed = true
    }
    val b = bmp
    if (isUrl && !failed && b != null) {
        androidx.compose.foundation.Image(
            bitmap = b,
            contentDescription = gift.name,
            modifier = Modifier.width(size.dp).height(size.dp),
            contentScale = androidx.compose.ui.layout.ContentScale.Fit,
        )
    } else {
        Text(if (!isUrl && icon.isNotBlank() && icon.length <= 4) icon else giftEmoji(gift.id), fontSize = (size * 0.9).sp)
    }
}

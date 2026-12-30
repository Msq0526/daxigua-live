package cn.starlive.nativeapp.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cn.starlive.nativeapp.AppViewModel
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject

@Composable
fun EarningsScreen(vm: AppViewModel) {
    val currencyName by vm.currencyName.collectAsStateWithLifecycle()
    var data by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }

    BackHandler { vm.openMe() }

    LaunchedEffect(Unit) {
        try {
            data = vm.api.giftEarnings(14)
        } catch (e: Exception) {
            error = vm.humanError(e)
        } finally {
            loading = false
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = { vm.openMe() }) {
                Text("‹ 返回", color = AppText)
            }
            Text("主播收益", color = AppText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        }

        if (loading) {
            CircularProgressIndicator(
                modifier = Modifier.padding(top = 40.dp).align(Alignment.CenterHorizontally),
                color = BrandRed,
                strokeWidth = 2.dp,
            )
            return@Column
        }
        if (error.isNotBlank()) {
            Text(error, color = Color(0xFFFF8A8A), fontSize = 13.sp, modifier = Modifier.padding(top = 30.dp))
            return@Column
        }
        val root = data ?: JSONObject()
        val totalCoins = root.optInt("totalCoins", 0)
        val totalCount = root.optInt("totalCount", 0)

        Card(
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
            shape = RoundedCornerShape(18.dp),
            colors = CardDefaults.cardColors(containerColor = AppSurface),
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp)) {
                Text("近 14 天礼物收益", color = AppMuted, fontSize = 12.sp)
                Row(verticalAlignment = Alignment.Bottom) {
                    Text("$totalCoins", color = Color(0xFFFBBF24), fontSize = 30.sp, fontWeight = FontWeight.Bold)
                    Spacer(Modifier.width(5.dp))
                    Text("$currencyName · 共 $totalCount 件礼物", color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
                }
                Text(
                    text = "礼物收益会进入余额，可在余额中查看和提现。",
                    color = AppMuted,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
        }

        val trend = root.optJSONArray("trend") ?: JSONArray()
        val recentTrend = mutableListOf<JSONObject>()
        for (i in maxOf(0, trend.length() - 7) until trend.length()) {
            trend.optJSONObject(i)?.let(recentTrend::add)
        }
        val maxTrend = recentTrend.maxOfOrNull { it.optInt("coins", 0) } ?: 0
        Text("收益趋势", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 16.dp, bottom = 4.dp))
        Surface(color = AppSurface, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.padding(12.dp)) {
                recentTrend.forEach { day ->
                    val coins = day.optInt("coins", 0)
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(vertical = 3.dp)) {
                        Text(day.optString("date"), color = AppMuted, fontSize = 10.sp, modifier = Modifier.width(46.dp))
                        Box(
                            modifier = Modifier.weight(1f).height(8.dp).background(AppBg, RoundedCornerShape(4.dp)),
                            contentAlignment = Alignment.CenterStart,
                        ) {
                            if (coins > 0 && maxTrend > 0) {
                                Box(
                                    modifier = Modifier.fillMaxWidth((coins.toFloat() / maxTrend).coerceIn(0f, 1f))
                                        .height(8.dp)
                                        .background(BrandRed, RoundedCornerShape(4.dp)),
                                )
                            }
                        }
                        Text("$coins", color = AppText, fontSize = 10.sp, modifier = Modifier.width(36.dp).padding(start = 6.dp))
                    }
                }
            }
        }

        val rooms = root.optJSONArray("rooms") ?: JSONArray()
        if (rooms.length() > 0) {
            Text("按直播间", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 14.dp))
            rooms.let { arr ->
                for (i in 0 until minOf(arr.length(), 10)) {
                    val room = arr.optJSONObject(i) ?: continue
                    Row(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(room.optString("title", room.optString("roomId")), color = AppText, fontSize = 13.sp)
                            Text("${room.optInt("count", 0)} 件礼物", color = AppMuted, fontSize = 11.sp)
                        }
                        Text("${room.optInt("coins", 0)} 币", color = Color(0xFFFBBF24), fontSize = 13.sp)
                    }
                }
            }
        }

        val gifters = root.optJSONArray("topGifters") ?: JSONArray()
        if (gifters.length() > 0) {
            Text("送礼榜", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 14.dp))
            gifters.let { arr ->
                for (i in 0 until minOf(arr.length(), 10)) {
                    val g = arr.optJSONObject(i) ?: continue
                    Row(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text("${i + 1}", color = BrandRed, fontSize = 13.sp, fontWeight = FontWeight.Bold, modifier = Modifier.width(26.dp))
                        Column(Modifier.weight(1f)) {
                            Text(g.optString("name", "用户"), color = AppText, fontSize = 13.sp)
                            Text("${g.optInt("count", 0)} 件礼物", color = AppMuted, fontSize = 11.sp)
                        }
                        Text("${g.optInt("coins", 0)} 币", color = Color(0xFFFBBF24), fontSize = 13.sp)
                    }
                }
            }
        }

        val recent = root.optJSONArray("recent") ?: JSONArray()
        Text("最近礼物", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 14.dp))
        if (recent.length() == 0) {
            Text("近 14 天还没有收到礼物", color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(top = 6.dp))
        } else {
            for (i in maxOf(0, recent.length() - 10) until recent.length()) {
                val r = recent.optJSONObject(i) ?: continue
                Row(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("${r.optString("fromName", "观众")} 送出 ${r.optString("giftName")} ×${r.optInt("count", 1)}", color = AppText, fontSize = 12.sp)
                        Text(formatEarnTime(r.optLong("ts", 0L)), color = AppMuted, fontSize = 10.sp)
                    }
                    Text("${r.optInt("total", 0)} 币", color = Color(0xFFFBBF24), fontSize = 12.sp)
                }
            }
        }
        Spacer(Modifier.height(30.dp))
    }
}

private fun formatEarnTime(ms: Long): String {
    if (ms <= 0L) return ""
    return java.text.SimpleDateFormat("MM-dd HH:mm", java.util.Locale.getDefault()).format(java.util.Date(ms))
}

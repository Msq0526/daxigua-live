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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.EarningsSummary
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 直播收益复盘（对齐旧版 MeScreen 的收益页）：
 * 时间范围（今天 / 昨天 / 本月 / 上月 / 最近 30 天）→ 汇总卡 → 场次明细。
 * 数据来自 /room/my-earnings（按场次统计），不再只显示近 14 天礼物。
 */
@Composable
fun EarningsScreen(vm: AppViewModel) {
    val currencyName by vm.currencyName.collectAsState()
    var range by remember { mutableStateOf("today") }
    var data by remember { mutableStateOf<EarningsSummary?>(null) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf("") }
    var reload by remember { mutableIntStateOf(0) }

    BackHandler { vm.openMe() }

    LaunchedEffect(range, reload) {
        loading = true
        error = ""
        try {
            data = vm.api.myEarnings(range)
        } catch (e: Exception) {
            error = vm.humanError(e)
        } finally {
            loading = false
        }
    }

    val ranges = listOf(
        "today" to "今天",
        "yesterday" to "昨天",
        "month" to "本月",
        "lastMonth" to "上月",
    )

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
            Text("直播收益", color = AppText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            TextButton(onClick = { reload++ }) {
                Text("刷新", color = BrandBlue, fontSize = 12.sp)
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            ranges.forEach { (key, label) ->
                FilterChip(
                    selected = range == key,
                    onClick = { range = key },
                    label = { Text(label, fontSize = 11.sp) },
                    colors = FilterChipDefaults.filterChipColors(
                        selectedContainerColor = BrandRed,
                        selectedLabelColor = Color.White,
                    ),
                )
            }
        }

        if (loading) {
            Box(Modifier.fillMaxWidth().padding(top = 40.dp), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = BrandRed, strokeWidth = 2.dp)
            }
            return@Column
        }
        if (error.isNotBlank()) {
            Text(error, color = Color(0xFFFF8A8A), fontSize = 13.sp, modifier = Modifier.padding(top = 24.dp))
            TextButton(onClick = { reload++ }) { Text("重试", color = BrandBlue) }
            return@Column
        }
        val d = data
        if (d == null) {
            Text("暂无数据", color = AppMuted, fontSize = 13.sp, modifier = Modifier.padding(top = 24.dp))
            return@Column
        }

        Card(
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
            shape = RoundedCornerShape(18.dp),
            colors = CardDefaults.cardColors(containerColor = AppSurface),
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp)) {
                Text("总收益（${currencyName}）", color = AppMuted, fontSize = 12.sp)
                Text(
                    "${d.totalCoins}",
                    color = Color(0xFFFBBF24),
                    fontSize = 30.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.padding(top = 2.dp),
                )
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Stat("场次", d.sessionCount.toString())
                    Stat("礼物笔数", d.giftCount.toString())
                    Stat("平均每场", d.avgCoins.toString())
                }
            }
        }

        Text("按天汇总", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 16.dp, bottom = 6.dp))
        if (d.daily.isEmpty()) {
            Text("这段时间还没有收益记录", color = AppMuted, fontSize = 12.sp)
        } else {
            val max = d.daily.maxOfOrNull { it.coins } ?: 0
            d.daily.forEach { day ->
                Row(
                    modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(day.date, color = AppMuted, fontSize = 11.sp, modifier = Modifier.width(88.dp))
                    Box(
                        modifier = Modifier.weight(1f).height(10.dp)
                            .background(Color(0xFF141A24), RoundedCornerShape(5.dp)),
                    ) {
                        if (day.coins > 0 && max > 0) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth((day.coins.toFloat() / max).coerceIn(0f, 1f))
                                    .height(10.dp)
                                    .background(BrandRed, RoundedCornerShape(5.dp)),
                            )
                        }
                    }
                    Text("${day.coins}", color = Color(0xFFFBBF24), fontSize = 11.sp, modifier = Modifier.width(60.dp).padding(start = 8.dp))
                }
            }
        }

        Text("场次明细", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 16.dp, bottom = 6.dp))
        if (d.sessions.isEmpty()) {
            Text("这段时间还没有场次", color = AppMuted, fontSize = 12.sp)
        } else {
            d.sessions.forEach { s ->
                Card(
                    modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                    shape = RoundedCornerShape(12.dp),
                    colors = CardDefaults.cardColors(containerColor = AppSurface),
                ) {
                    Column(Modifier.fillMaxWidth().padding(12.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                s.title?.ifBlank { "未命名直播间" } ?: "未命名直播间",
                                color = AppText,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.weight(1f),
                            )
                            Text("${s.coins} $currencyName", color = Color(0xFFFBBF24), fontSize = 12.sp)
                        }
                        Text(
                            text = "${formatEarnTime(s.startedAt)} · ${formatDuration(s.durationSeconds)} · ${s.giftCount} 件礼物" +
                                if (s.status == "live") " · 直播中" else "",
                            color = AppMuted,
                            fontSize = 11.sp,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                    }
                }
            }
        }
        Spacer(Modifier.height(30.dp))
    }
}

@Composable
private fun Stat(label: String, value: String) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Text(value, color = AppText, fontSize = 17.sp, fontWeight = FontWeight.Bold)
        Text(label, color = AppMuted, fontSize = 11.sp, modifier = Modifier.padding(top = 2.dp))
    }
}

private fun formatEarnTime(ms: Long): String {
    if (ms <= 0L) return "--"
    return SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault()).format(Date(ms))
}

private fun formatDuration(sec: Int): String {
    val s = sec.coerceAtLeast(0)
    val h = s / 3600
    val m = (s % 3600) / 60
    return if (h > 0) "${h}小时${m}分" else "${m}分钟"
}

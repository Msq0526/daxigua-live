package cn.starlive.nativeapp.ui

import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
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
import cn.starlive.nativeapp.AppViewModel
import org.json.JSONArray
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun RankScreen(vm: AppViewModel) {
    var tab by remember { mutableStateOf("rooms") }
    var metric by remember { mutableStateOf("gifts") }
    var period by remember { mutableStateOf("day") }
    var rows by remember { mutableStateOf<JSONArray>(JSONArray()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf("") }

    BackHandler { vm.goHome() }

    LaunchedEffect(tab, metric, period) {
        loading = true
        error = ""
        try {
            rows = when (tab) {
                "rooms" -> vm.api.roomRank(metric, period)
                "users" -> vm.api.userRank(metric, period)
                else -> vm.api.vipRank()
            }
        } catch (e: Exception) {
            rows = JSONArray()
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
            TextButton(onClick = { vm.goHome() }) {
                Text("‹ 返回", color = AppText)
            }
            Text("排行榜", color = AppText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            listOf("rooms" to "房间榜", "users" to "用户榜", "vip" to "VIP 榜").forEach { (key, label) ->
                FilterChip(
                    selected = tab == key,
                    onClick = {
                        tab = key
                        metric = if (key == "users") "gifts_received" else "gifts"
                    },
                    label = { Text(label, fontSize = 12.sp) },
                    colors = FilterChipDefaults.filterChipColors(
                        selectedContainerColor = BrandRed,
                        selectedLabelColor = Color.White,
                    ),
                )
            }
        }

        if (tab != "vip") {
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (tab == "rooms") {
                    listOf("gifts" to "礼物榜", "viewers" to "人气榜").forEach { (key, label) ->
                        FilterChip(
                            selected = metric == key,
                            onClick = { metric = key },
                            label = { Text(label, fontSize = 11.sp) },
                        )
                    }
                } else {
                    listOf("gifts_received" to "收礼榜", "coins_spent" to "消费榜").forEach { (key, label) ->
                        FilterChip(
                            selected = metric == key,
                            onClick = { metric = key },
                            label = { Text(label, fontSize = 11.sp) },
                        )
                    }
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                listOf("day" to "日榜", "week" to "周榜", "all" to "总榜").forEach { (key, label) ->
                    FilterChip(
                        selected = period == key,
                        onClick = { period = key },
                        label = { Text(label, fontSize = 11.sp) },
                    )
                }
            }
        }

        if (loading) {
            Box(modifier = Modifier.fillMaxWidth().padding(top = 50.dp), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = BrandRed, strokeWidth = 2.dp)
            }
        } else if (error.isNotBlank()) {
            Text(error, color = Color(0xFFFF8A8A), fontSize = 13.sp, modifier = Modifier.padding(top = 30.dp))
        } else if (rows.length() == 0) {
            Text("这个榜单暂时没有数据", color = AppMuted, fontSize = 13.sp, modifier = Modifier.padding(top = 30.dp))
        } else {
            for (i in 0 until rows.length()) {
                val row = rows.optJSONObject(i) ?: continue
                val roomId = row.optString("roomId")
                Surface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 8.dp)
                        .let { m ->
                            if (tab == "rooms" && roomId.isNotBlank()) {
                                m.then(Modifier.clickable { vm.openWatch(roomId) })
                            } else m
                        },
                    color = AppSurface,
                    shape = RoundedCornerShape(14.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "${i + 1}",
                            color = if (i < 3) Color(0xFFFBBF24) else AppMuted,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.Bold,
                            modifier = Modifier.width(34.dp),
                        )
                        Column(Modifier.weight(1f)) {
                            if (tab == "rooms") {
                                Text(row.optString("title", "直播间"), color = AppText, fontSize = 14.sp)
                                Text(row.optString("ownerName", ""), color = AppMuted, fontSize = 11.sp)
                            } else {
                                Text(row.optString("userName", "用户"), color = AppText, fontSize = 14.sp)
                                if (tab == "users") {
                                    Text(row.optString("userId", ""), color = AppMuted.copy(alpha = 0.7f), fontSize = 10.sp)
                                } else {
                                    Text(vipExpiry(row.optLong("expiresAt", 0L)), color = AppMuted, fontSize = 11.sp)
                                }
                            }
                        }
                        Text(
                            text = when {
                                tab == "rooms" && metric == "viewers" -> "${row.optInt("metricValue", 0)} 人"
                                tab == "rooms" -> "${row.optInt("metricValue", 0)} 币"
                                tab == "users" && metric == "coins_spent" -> "消费 ${row.optInt("metricValue", 0)} 币"
                                tab == "users" -> "收礼 ${row.optInt("metricValue", 0)} 币"
                                else -> ""
                            },
                            color = Color(0xFFFBBF24),
                            fontSize = 12.sp,
                        )
                    }
                }
            }
        }
        Spacer(Modifier.height(30.dp))
    }
}

private fun vipExpiry(ms: Long): String {
    if (ms <= 0L) return ""
    if (ms >= 4000000000000L) return "永久会员"
    return "有效期至 " + SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(Date(ms))
}

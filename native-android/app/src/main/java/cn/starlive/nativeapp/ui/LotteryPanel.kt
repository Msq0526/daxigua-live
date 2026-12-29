package cn.starlive.nativeapp.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun LotteryPanel(
    lottery: JSONObject?,
    isOwner: Boolean,
    busy: Boolean,
    result: String,
    onDismiss: () -> Unit,
    onCreate: (title: String, winnerCount: Int, durationSec: Int) -> Unit,
    onJoin: (lotteryId: String) -> Unit,
    onDraw: (lotteryId: String) -> Unit,
    onRefresh: () -> Unit,
) {
    var title by remember { mutableStateOf("幸运抽奖") }
    var winners by remember { mutableStateOf("1") }
    var duration by remember { mutableStateOf("60") }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
            shape = RoundedCornerShape(18.dp),
            color = AppSurface,
        ) {
            Column(
                modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("🎉 抽奖", color = AppText, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                    TextButton(onClick = onRefresh) {
                        Text("刷新", color = BrandBlue, fontSize = 12.sp)
                    }
                    TextButton(onClick = onDismiss) {
                        Text("关闭", color = AppMuted)
                    }
                }

                val active = lottery
                if (active == null) {
                    Text("当前没有进行中的抽奖", color = AppMuted, fontSize = 13.sp, modifier = Modifier.padding(top = 8.dp))
                    if (isOwner) {
                        Text("发起抽奖", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 12.dp))
                        OutlinedTextField(
                            value = title,
                            onValueChange = { title = it.take(30) },
                            label = { Text("抽奖标题") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(modifier = Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                            OutlinedTextField(
                                value = winners,
                                onValueChange = { winners = it.filter { ch -> ch.isDigit() }.take(3) },
                                label = { Text("中奖人数") },
                                singleLine = true,
                                modifier = Modifier.weight(1f),
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            )
                            androidx.compose.foundation.layout.Spacer(Modifier.width(8.dp))
                            OutlinedTextField(
                                value = duration,
                                onValueChange = { duration = it.filter { ch -> ch.isDigit() }.take(4) },
                                label = { Text("持续秒数") },
                                singleLine = true,
                                modifier = Modifier.weight(1f),
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            )
                        }
                        Button(
                            onClick = {
                                onCreate(title, winners.toIntOrNull() ?: 0, duration.toIntOrNull() ?: 0)
                            },
                            enabled = !busy && title.isNotBlank(),
                            modifier = Modifier.fillMaxWidth().height(44.dp).padding(top = 8.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            Text(if (busy) "创建中…" else "发起抽奖", color = Color.White)
                        }
                    }
                } else {
                    Text(active.optString("title", "抽奖"), color = AppText, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    Text(
                        text = "中奖人数 ${active.optInt("winnerCount", 1)} · 已参与 ${active.optInt("participants", 0)} 人",
                        color = Color(0xFFFBBF24),
                        fontSize = 12.sp,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                    val endsAt = active.optLong("endsAt", 0L)
                    if (endsAt > 0L) {
                        Text(
                            text = "结束时间 ${SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(endsAt))}",
                            color = AppMuted,
                            fontSize = 11.sp,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (isOwner) {
                            Button(
                                onClick = { onDraw(active.optString("id")) },
                                enabled = !busy,
                                modifier = Modifier.weight(1f),
                                colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                                shape = RoundedCornerShape(12.dp),
                            ) {
                                Text(if (busy) "处理中…" else "开奖", color = Color.White)
                            }
                        } else {
                            Button(
                                onClick = { onJoin(active.optString("id")) },
                                enabled = !busy,
                                modifier = Modifier.weight(1f),
                                colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                                shape = RoundedCornerShape(12.dp),
                            ) {
                                Text(if (busy) "提交中…" else "参与抽奖", color = Color.White)
                            }
                        }
                    }
                }

                if (result.isNotBlank()) {
                    Text(result, color = Color(0xFFFBBF24), fontSize = 13.sp, modifier = Modifier.padding(top = 12.dp))
                }
            }
        }
    }
}

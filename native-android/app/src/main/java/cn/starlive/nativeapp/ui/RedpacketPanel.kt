package cn.starlive.nativeapp.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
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
import cn.starlive.nativeapp.data.Redpacket

@Composable
fun RedpacketPanel(
    packets: List<Redpacket>,
    sending: Boolean,
    claimingId: String,
    onDismiss: () -> Unit,
    onCreate: (total: Int, count: Int, mode: String) -> Unit,
    onClaim: (Redpacket) -> Unit,
) {
    var totalText by remember { mutableStateOf("") }
    var countText by remember { mutableStateOf("") }
    var mode by remember { mutableStateOf("random") }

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
                    Text("🧧 红包", color = AppText, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                    TextButton(onClick = onDismiss) {
                        Text("关闭", color = AppMuted)
                    }
                }
                Text("发红包", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 4.dp))
                Row(modifier = Modifier.fillMaxWidth().padding(top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = totalText,
                        onValueChange = { totalText = it.filter { ch -> ch.isDigit() }.take(9) },
                        label = { Text("总金额") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    )
                    Spacer(Modifier.width(8.dp))
                    OutlinedTextField(
                        value = countText,
                        onValueChange = { countText = it.filter { ch -> ch.isDigit() }.take(4) },
                        label = { Text("个数") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    )
                }
                Row(modifier = Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf("random" to "拼手气", "equal" to "平均分").forEach { (key, label) ->
                        FilterChip(
                            selected = mode == key,
                            onClick = { mode = key },
                            label = { Text(label, fontSize = 11.sp) },
                            colors = FilterChipDefaults.filterChipColors(
                                selectedContainerColor = BrandRed,
                                selectedLabelColor = Color.White,
                            ),
                        )
                    }
                }
                Button(
                    onClick = {
                        val total = totalText.toIntOrNull()
                        val count = countText.toIntOrNull()
                        if (total != null && count != null) onCreate(total, count, mode)
                    },
                    enabled = !sending && totalText.toIntOrNull() != null && countText.toIntOrNull() != null,
                    modifier = Modifier.fillMaxWidth().height(44.dp).padding(top = 2.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                    shape = RoundedCornerShape(12.dp),
                ) {
                    Text(if (sending) "发送中…" else "发红包", color = Color.White, fontWeight = FontWeight.SemiBold)
                }

                Text("房间红包", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 12.dp))
                if (packets.isEmpty()) {
                    Text("暂时没有红包", color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(top = 6.dp))
                }
                packets.take(20).forEach { packet ->
                    Surface(
                        modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                        color = AppBg,
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text("🧧 ${packet.total} 币 / ${packet.count} 个", color = AppText, fontSize = 13.sp)
                                Text(
                                    text = "已领 ${packet.claimed}/${packet.count}" +
                                        if (packet.empty) " · 已抢完" else if (packet.expired) " · 已过期" else "",
                                    color = AppMuted,
                                    fontSize = 11.sp,
                                )
                            }
                            TextButton(
                                onClick = { onClaim(packet) },
                                enabled = claimingId.isBlank() && !packet.empty && !packet.expired && !packet.refunded,
                            ) {
                                Text(
                                    if (claimingId == packet.id) "领取中…" else "抢红包",
                                    color = if (packet.empty || packet.expired || packet.refunded) AppMuted else BrandBlue,
                                    fontSize = 12.sp,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

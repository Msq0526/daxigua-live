package cn.starlive.nativeapp.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import cn.starlive.nativeapp.data.MicInfo
import cn.starlive.nativeapp.data.MicSeat

/**
 * 连麦面板（对齐旧版 RN 麦克风/麦位交互）：
 * - 观众：申请连麦（付费，服务端扣费托管）、取消申请、下麦；
 * - 房主：待审批名单（同意/拒绝）、在麦名单（结束连麦）、价格与麦位数提示。
 */
@Composable
fun MicPanel(
    roomType: String,
    info: MicInfo?,
    isOwner: Boolean,
    busy: Boolean,
    error: String,
    onDismiss: () -> Unit,
    onApply: () -> Unit,
    onEnd: (String) -> Unit,
    onApprove: (String, Boolean) -> Unit,
) {
    val mine = info?.myApplication
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
            color = AppSurface,
            shape = RoundedCornerShape(18.dp),
        ) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row {
                    Text("🎙️ 连麦", color = AppText, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                    TextButton(onClick = onDismiss) { Text("关闭", color = AppMuted) }
                }
                if (roomType == "redirect") {
                    Text("该直播间仅可观看", color = AppMuted, fontSize = 12.sp)
                    return@Column
                }
                if (info == null) {
                    Text("加载中…", color = AppMuted, fontSize = 13.sp)
                } else if (!info.enabled) {
                    Text("该直播间没有开启连麦", color = AppMuted, fontSize = 13.sp)
                } else {
                    Text(
                        "连麦 ${info.priceCoins} 币/次 · 最多 ${info.maxSeats} 个麦位 · 上麦后你的摄像头会推到麦位，全房间可见",
                        color = AppMuted,
                        fontSize = 12.sp,
                    )
                    if (error.isNotBlank()) {
                        Text(error, color = Color(0xFFFF8A8A), fontSize = 12.sp)
                    }
                    if (isOwner) {
                        val pending = info.pending
                        Text("待审批（${pending.size}）", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                        if (pending.isEmpty()) {
                            Text("暂无连麦申请", color = AppMuted, fontSize = 12.sp)
                        }
                        pending.forEach { p ->
                            Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                                Text(
                                    "${p.userName} · ${p.priceCoins} 币 · 麦位 ${p.seatNo}",
                                    color = AppText,
                                    fontSize = 13.sp,
                                    modifier = Modifier.weight(1f),
                                )
                                TextButton(onClick = { onApprove(p.id, true) }, enabled = !busy) {
                                    Text("同意", color = Color(0xFF34D399), fontSize = 12.sp)
                                }
                                TextButton(onClick = { onApprove(p.id, false) }, enabled = !busy) {
                                    Text("拒绝", color = Color(0xFFFF8A8A), fontSize = 12.sp)
                                }
                            }
                        }
                        Text("在麦（${info.activeSeats.size}）", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 6.dp))
                        if (info.activeSeats.isEmpty()) {
                            Text("还没有人在麦上", color = AppMuted, fontSize = 12.sp)
                        }
                        info.activeSeats.forEach { s ->
                            Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                                Text(
                                    "${s.seatNo} 号麦 · ${s.userName}",
                                    color = AppText,
                                    fontSize = 13.sp,
                                    modifier = Modifier.weight(1f),
                                )
                                TextButton(onClick = { onEnd(s.id) }, enabled = !busy) {
                                    Text("结束连麦", color = Color(0xFFFF8A8A), fontSize = 12.sp)
                                }
                            }
                        }
                    } else {
                        if (info.activeSeats.isNotEmpty()) {
                            Text("在麦（${info.activeSeats.size}）", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                            info.activeSeats.forEach { s ->
                                Text("${s.seatNo} 号麦 · ${s.userName}", color = AppMuted, fontSize = 12.sp)
                            }
                        }
                        when (mine?.status) {
                            "pending" -> {
                                Text("你的连麦申请正在等待房主审批（${mine!!.seatNo} 号麦）", color = Color(0xFFFBBF24), fontSize = 12.sp)
                                Button(
                                    onClick = { onEnd(mine.id) },
                                    enabled = !busy,
                                    modifier = Modifier.fillMaxWidth().height(44.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF3B1F25)),
                                    shape = RoundedCornerShape(12.dp),
                                ) { Text("取消申请", color = Color(0xFFFFC9CC)) }
                            }
                            "active" -> {
                                Text("你正在 ${mine!!.seatNo} 号麦位上", color = Color(0xFF34D399), fontSize = 12.sp)
                                Button(
                                    onClick = { onEnd(mine.id) },
                                    enabled = !busy,
                                    modifier = Modifier.fillMaxWidth().height(44.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF3B1F25)),
                                    shape = RoundedCornerShape(12.dp),
                                ) { Text("结束连麦", color = Color(0xFFFFC9CC)) }
                            }
                            else -> {
                                Button(
                                    onClick = onApply,
                                    enabled = !busy && info.activeSeats.size < info.maxSeats,
                                    modifier = Modifier.fillMaxWidth().height(46.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                                    shape = RoundedCornerShape(12.dp),
                                ) {
                                    if (busy) {
                                        CircularProgressIndicator(modifier = Modifier.height(18.dp), color = Color.White, strokeWidth = 2.dp)
                                    } else {
                                        Text("申请连麦（${info.priceCoins} 币）", color = Color.White)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

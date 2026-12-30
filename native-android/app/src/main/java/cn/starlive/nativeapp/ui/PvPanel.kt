package cn.starlive.nativeapp.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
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
import cn.starlive.nativeapp.data.PvCallView

/**
 * 私密通话面板（对齐旧版房间内私密通话交互）：
 * - 观众：选套餐发起 1v1 私密通话，等待主播接通；pending 可取消；
 * - 主播：待审批列表（同意/拒绝），当前进行中的通话（进入通话页/挂断）；
 * - 双方：接通后进入通话页（CallScreen），通话页可缩小回房间。
 */
@Composable
fun PvPanel(
    view: PvCallView?,
    isOwner: Boolean,
    roomType: String,
    busy: Boolean,
    error: String,
    onDismiss: () -> Unit,
    onApply: (Int) -> Unit,
    onApprove: (String, Boolean) -> Unit,
    onEnd: (String) -> Unit,
    onOpenCall: () -> Unit,
) {
    var pkgIndex by remember { mutableStateOf(0) }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        androidx.compose.material3.Surface(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
            color = AppSurface,
            shape = RoundedCornerShape(18.dp),
        ) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row {
                    Text("📞 私密通话", color = AppText, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                    TextButton(onClick = onDismiss) { Text("关闭", color = AppMuted) }
                }
                if (roomType == "redirect") {
                    Text("该直播间仅可观看", color = AppMuted, fontSize = 12.sp)
                    return@Column
                }
                if (view == null) {
                    Text("加载中…", color = AppMuted, fontSize = 13.sp)
                } else if (!view.pvEnabled || !view.pvAvailable) {
                    Text("该直播间未开启私密通话", color = AppMuted, fontSize = 13.sp)
                } else {
                    if (error.isNotBlank()) Text(error, color = Color(0xFFFF8A8A), fontSize = 12.sp)
                    if (isOwner) {
                        val pending = view.ownerPending
                        Text("待审批（${pending.size}）", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                        if (pending.isEmpty()) Text("暂无私密通话申请", color = AppMuted, fontSize = 12.sp)
                        pending.forEach { p ->
                            Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                                Text(
                                    "${p.userName} 请求通话" + (if (p.minutes > 0) " · ${p.minutes} 分钟" else ""),
                                    color = AppText,
                                    fontSize = 13.sp,
                                    modifier = Modifier.weight(1f),
                                )
                                TextButton(onClick = { onApprove(p.id, true) }, enabled = !busy) {
                                    Text("接通", color = Color(0xFF34D399), fontSize = 12.sp)
                                }
                                TextButton(onClick = { onApprove(p.id, false) }, enabled = !busy) {
                                    Text("拒绝", color = Color(0xFFFF8A8A), fontSize = 12.sp)
                                }
                            }
                        }
                        val active = view.ownerActive
                        if (active != null) {
                            Text(
                                "正在与 ${active.userName} 私密通话 · ${active.minutes} 分钟",
                                color = Color(0xFFFBBF24),
                                fontSize = 13.sp,
                            )
                            Button(
                                onClick = onOpenCall,
                                modifier = Modifier.fillMaxWidth(),
                                colors = ButtonDefaults.buttonColors(containerColor = BrandBlue),
                                shape = RoundedCornerShape(10.dp),
                            ) { Text("进入通话", color = Color.White) }
                            TextButton(onClick = { onEnd(active.id) }, enabled = !busy) {
                                Text("挂断", color = Color(0xFFFF8A8A), fontSize = 12.sp)
                            }
                        }
                    } else {
                        val mine = view.myCall
                        when (mine?.status) {
                            "pending" -> {
                                Text("等待主播接通…（取消全额退款）", color = Color(0xFFFBBF24), fontSize = 12.sp)
                                TextButton(onClick = { onEnd(mine.callId) }, enabled = !busy) {
                                    Text("取消申请", color = Color(0xFFFF8A8A), fontSize = 12.sp)
                                }
                            }
                            "active" -> {
                                Text("通话已接通 · ${mine.minutes} 分钟", color = Color(0xFF34D399), fontSize = 12.sp)
                                Button(
                                    onClick = onOpenCall,
                                    modifier = Modifier.fillMaxWidth(),
                                    colors = ButtonDefaults.buttonColors(containerColor = BrandBlue),
                                    shape = RoundedCornerShape(10.dp),
                                ) { Text("进入通话", color = Color.White) }
                                TextButton(onClick = { onEnd(mine.callId) }, enabled = !busy) {
                                    Text("挂断", color = Color(0xFFFF8A8A), fontSize = 12.sp)
                                }
                            }
                            else -> {
                                if (view.busy?.inCall == true) {
                                    Text("主播正在私密通话中", color = AppMuted, fontSize = 12.sp)
                                }
                                Text("选择时长", color = AppText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                                view.packages.forEachIndexed { i, p ->
                                    Button(
                                        onClick = { pkgIndex = i },
                                        modifier = Modifier.fillMaxWidth(),
                                        colors = ButtonDefaults.buttonColors(
                                            containerColor = if (pkgIndex == i) BrandBlue else AppBg,
                                        ),
                                        shape = RoundedCornerShape(10.dp),
                                    ) {
                                        Text(
                                            "${p.minutes} 分钟 · ${p.coins} 币" + (if (pkgIndex == i) " ✓" else ""),
                                            color = Color.White,
                                            fontSize = 13.sp,
                                        )
                                    }
                                }
                                Button(
                                    onClick = { onApply(pkgIndex) },
                                    enabled = !busy,
                                    modifier = Modifier.fillMaxWidth().height(46.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                                    shape = RoundedCornerShape(10.dp),
                                ) { Text(if (busy) "处理中…" else "发起私密通话", color = Color.White, fontWeight = FontWeight.SemiBold) }
                                Text(
                                    "接通后进入全屏通话，只有你和主播能看到彼此画面；挂断按已履约结算。",
                                    color = AppMuted,
                                    fontSize = 11.sp,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

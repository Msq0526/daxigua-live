package cn.starlive.nativeapp.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.data.VipPackage

/**
 * 付费墙（对齐旧版 PaywallOverlay）：
 * - kind = "insufficient_balance"：付费房余额不足，引导去充值；
 * - 其它（trial_expired / site_trial_expired）：免费试看结束，引导开通会员；
 * 会员档位来自 /vip/status.packages，可逐档选择后购买；购买成功后由调用方恢复心跳与播放。
 */
@Composable
fun PaywallOverlay(
    kind: String,
    vipPackages: List<VipPackage>,
    vipPriceCoins: Int,
    vipDurationHours: Int,
    pricePerMinCoins: Int,
    busy: Boolean,
    message: String,
    onPurchase: (Int) -> Unit,
    onRecharge: () -> Unit,
    onExit: () -> Unit,
) {
    val balance = kind == "insufficient_balance"
    val title = if (balance) "余额不足" else "试看结束"
    val desc = if (balance) {
        "本直播间 ${pricePerMinCoins} 币/分钟，余额不足，请先充值"
    } else {
        "免费试看已结束，开通会员后可畅看全站直播间"
    }
    Surface(
        modifier = Modifier.fillMaxSize(),
        color = Color(0xD9020611),
    ) {
        Column(
            modifier = Modifier.fillMaxSize().padding(24.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Surface(
                color = Color(0xFF141A24),
                shape = RoundedCornerShape(16.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier.padding(20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(if (balance) "💸" else "🎬", fontSize = 32.sp)
                    Text(
                        title,
                        color = Color(0xFFF1F5F9),
                        fontSize = 17.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                    Text(
                        desc,
                        color = Color(0xFF94A3B8),
                        fontSize = 13.sp,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                    if (message.isNotBlank()) {
                        Text(
                            message,
                            color = Color(0xFFF87171),
                            fontSize = 12.sp,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.padding(top = 8.dp),
                        )
                    }
                    if (!balance) {
                        if (vipPackages.isNotEmpty()) {
                            Column(
                                modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                vipPackages.forEachIndexed { index, pkg ->
                                    Button(
                                        onClick = { onPurchase(index) },
                                        enabled = !busy,
                                        modifier = Modifier.fillMaxWidth(),
                                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1E3A8A)),
                                        shape = RoundedCornerShape(10.dp),
                                    ) {
                                        Text(
                                            text = (if (pkg.permanent) "永久会员" else "${pkg.days} 天会员") +
                                                " · ${pkg.coins} 币",
                                            color = Color.White,
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                    }
                                }
                            }
                        } else {
                            Button(
                                onClick = { onPurchase(0) },
                                enabled = !busy,
                                modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
                                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFD97706)),
                                shape = RoundedCornerShape(10.dp),
                            ) {
                                Text(
                                    if (busy) "处理中…" else "开通会员 ${vipPriceCoins} 币 / ${vipDurationHours} 小时",
                                    color = Color.White,
                                    fontWeight = FontWeight.Bold,
                                )
                            }
                        }
                    } else {
                        Button(
                            onClick = onRecharge,
                            modifier = Modifier.fillMaxWidth().padding(top = 14.dp).height(46.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFD97706)),
                            shape = RoundedCornerShape(10.dp),
                        ) { Text("去充值", color = Color.White, fontWeight = FontWeight.Bold) }
                    }
                    if (busy) {
                        CircularProgressIndicator(
                            modifier = Modifier.padding(top = 10.dp).height(20.dp),
                            color = Color(0xFF60A5FA),
                            strokeWidth = 2.dp,
                        )
                    }
                    Row(modifier = Modifier.fillMaxWidth().padding(top = 10.dp)) {
                        Text(
                            text = "试看额度在所有直播间累计，换房间不会重新计时；余额可在「我的」页充值。",
                            color = Color(0xFF64748B),
                            fontSize = 11.sp,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    TextButton(onClick = onExit, enabled = !busy) {
                        Text(if (balance) "退出" else "退出直播间", color = Color(0xFFCBD5E1), fontSize = 13.sp)
                    }
                }
            }
            Spacer(Modifier.height(10.dp))
        }
    }
}

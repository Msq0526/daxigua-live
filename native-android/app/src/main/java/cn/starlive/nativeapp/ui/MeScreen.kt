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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.Balance
import cn.starlive.nativeapp.data.VipStatus
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun MeScreen(vm: AppViewModel) {
    val user by vm.user.collectAsStateWithLifecycle()
    var balance by remember { mutableStateOf(Balance()) }
    var vip by remember { mutableStateOf(VipStatus()) }
    var loading by remember { mutableStateOf(true) }
    var busyIndex by remember { mutableStateOf(-1) }
    val scope = rememberCoroutineScope()

    BackHandler { vm.goHome() }

    suspend fun loadData() {
        loading = true
        try {
            balance = vm.api.balance()
            vip = vm.api.vipStatus()
        } catch (e: Exception) {
            vm.showMessage(vm.humanError(e))
        } finally {
            loading = false
        }
    }

    LaunchedEffect(Unit) { loadData() }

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
            Text(
                text = "我的",
                color = AppText,
                fontSize = 20.sp,
                fontWeight = FontWeight.SemiBold,
            )
        }

        Card(
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
            shape = RoundedCornerShape(18.dp),
            colors = CardDefaults.cardColors(containerColor = AppSurface),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier.size(60.dp).background(BrandRed, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("🍉", fontSize = 28.sp)
                }
                Spacer(Modifier.width(14.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        text = user?.name?.ifBlank { user?.username }.orEmpty().ifBlank { "用户" },
                        color = AppText,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.Bold,
                    )
                    Text(
                        text = "@${user?.username.orEmpty()}",
                        color = AppMuted,
                        fontSize = 12.sp,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                    if (!user?.levelBadge.isNullOrBlank()) {
                        Text(
                            text = user?.levelBadge.orEmpty(),
                            color = Color(0xFFFBBF24),
                            fontSize = 11.sp,
                            modifier = Modifier.padding(top = 3.dp),
                        )
                    }
                    Text(
                        text = "UID ${user?.id.orEmpty()} · ${vm.api.serverUrl}",
                        color = AppMuted.copy(alpha = 0.75f),
                        fontSize = 10.sp,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
            }
        }

        Card(
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
            shape = RoundedCornerShape(18.dp),
            colors = CardDefaults.cardColors(containerColor = AppSurface),
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("💰 余额", color = AppText, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                    TextButton(onClick = { vm.openWithdraw() }) {
                        Text("提现", color = Color(0xFFFBBF24), fontSize = 12.sp)
                    }
                    TextButton(onClick = { vm.openRecharge() }) {
                        Text("充值", color = BrandRed, fontSize = 12.sp)
                    }
                    TextButton(onClick = { scope.launch { loadData() } }) {
                        Text("刷新", color = BrandBlue, fontSize = 12.sp)
                    }
                }
                Row(verticalAlignment = Alignment.Bottom) {
                    Text("${balance.coins}", color = Color(0xFFFBBF24), fontSize = 30.sp, fontWeight = FontWeight.Bold)
                    Spacer(Modifier.width(5.dp))
                    Text("星币", color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
                }
                Text(
                    text = "累计充值 ${balance.totalRecharged} 币 · 累计提现 ${balance.totalWithdrawn} 币",
                    color = AppMuted,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(top = 2.dp),
                )
                Text(
                    text = "充值、订单与提现页面正在迁移，当前可先查看余额。",
                    color = AppMuted.copy(alpha = 0.8f),
                    fontSize = 11.sp,
                    modifier = Modifier.padding(top = 6.dp),
                )
            }
        }

        Card(
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
            shape = RoundedCornerShape(18.dp),
            colors = CardDefaults.cardColors(containerColor = AppSurface),
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp)) {
                Text("👑 会员", color = AppText, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Text(
                    text = when {
                        !vip.enabled -> "本站暂未开启会员功能"
                        vip.active && vip.permanent -> "永久会员，已开通"
                        vip.active -> "会员有效至 ${formatTime(vip.expiresAt)}"
                        else -> "尚未开通会员"
                    },
                    color = if (vip.active) Color(0xFFFBBF24) else AppMuted,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(top = 4.dp, bottom = 8.dp),
                )
                if (loading) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(22.dp),
                        color = BrandRed,
                        strokeWidth = 2.dp,
                    )
                }
                if (vip.enabled) {
                    vip.packages.forEachIndexed { index, pkg ->
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(
                                    text = if (pkg.permanent) "永久会员" else "${pkg.days} 天会员",
                                    color = AppText,
                                    fontSize = 13.sp,
                                )
                                Text(
                                    text = "${pkg.coins} 星币",
                                    color = AppMuted,
                                    fontSize = 11.sp,
                                )
                            }
                            Button(
                                onClick = {
                                    if (busyIndex >= 0) return@Button
                                    busyIndex = index
                                    scope.launch {
                                        try {
                                            vm.api.purchaseVip(index)
                                            vm.showMessage("会员开通成功")
                                            loadData()
                                        } catch (e: Exception) {
                                            vm.showMessage(vm.humanError(e))
                                        } finally {
                                            busyIndex = -1
                                        }
                                    }
                                },
                                enabled = busyIndex < 0 && !(vip.active && vip.permanent),
                                colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                                shape = RoundedCornerShape(12.dp),
                                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 14.dp, vertical = 5.dp),
                            ) {
                                if (busyIndex == index) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(14.dp),
                                        color = Color.White,
                                        strokeWidth = 2.dp,
                                    )
                                } else {
                                    Text(if (vip.active) "续费" else "开通", color = Color.White, fontSize = 12.sp)
                                }
                            }
                        }
                    }
                }
            }
        }

        Spacer(Modifier.height(18.dp))
        Surface(
            modifier = Modifier.fillMaxWidth(),
            color = AppSurface,
            shape = RoundedCornerShape(14.dp),
        ) {
            Column(Modifier.padding(14.dp)) {
                Text("服务器", color = AppMuted, fontSize = 11.sp)
                Text(vm.api.serverUrl, color = AppText, fontSize = 12.sp, modifier = Modifier.padding(top = 2.dp))
                Spacer(Modifier.height(6.dp))
                Text("注册时填写的邀请码、邮箱等信息以服务端账号为准。", color = AppMuted, fontSize = 11.sp)
            }
        }
        Spacer(Modifier.height(18.dp))
        Button(
            onClick = { vm.logout() },
            modifier = Modifier.fillMaxWidth().height(46.dp),
            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF3B1F25)),
            shape = RoundedCornerShape(14.dp),
        ) {
            Text("退出登录", color = Color(0xFFFFC9CC), fontSize = 14.sp)
        }
        Spacer(Modifier.height(30.dp))
    }
}

private fun formatTime(ms: Long): String {
    if (ms <= 0L) return "-"
    return SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault()).format(Date(ms))
}

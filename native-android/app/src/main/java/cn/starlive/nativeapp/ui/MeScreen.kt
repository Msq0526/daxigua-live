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
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.BuildConfig
import cn.starlive.nativeapp.data.Balance
import cn.starlive.nativeapp.data.VipStatus
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun MeScreen(vm: AppViewModel) {
    val user by vm.user.collectAsStateWithLifecycle()
    val currencyName by vm.currencyName.collectAsStateWithLifecycle()
    val features by vm.features.collectAsStateWithLifecycle()
    var balance by remember { mutableStateOf(Balance()) }
    var vip by remember { mutableStateOf(VipStatus()) }
    var loading by remember { mutableStateOf(true) }
    var busyIndex by remember { mutableStateOf(-1) }
    var editOpen by remember { mutableStateOf(false) }
    var passwordOpen by remember { mutableStateOf(false) }
    var nameText by remember { mutableStateOf("") }
    var emailText by remember { mutableStateOf("") }
    var avatarText by remember { mutableStateOf("") }
    var oldPassword by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var savingProfile by remember { mutableStateOf(false) }
    var savingPassword by remember { mutableStateOf(false) }
    var permOpen by remember { mutableStateOf(false) }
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
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = { vm.checkForUpdate(silent = false) }) {
                Text("检查更新", color = BrandBlue, fontSize = 12.sp)
            }
            Text(
                text = "当前版本 v${BuildConfig.VERSION_NAME}",
                color = AppMuted,
                fontSize = 11.sp,
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.End,
        ) {
            if (user?.canBroadcast == true) {
                TextButton(onClick = { vm.openEarnings() }) {
                    Text("主播收益", color = Color(0xFFFBBF24), fontSize = 12.sp)
                }
            }
            if (user?.canBroadcast != true && user?.isSuperAdmin != true) {
                TextButton(onClick = { permOpen = true }) {
                    Text("申请开播", color = BrandBlue, fontSize = 12.sp)
                }
            }
            TextButton(onClick = { vm.openProfile() }) {
                Text("个人资料", color = BrandBlue, fontSize = 12.sp)
            }
            TextButton(onClick = {
                nameText = user?.name.orEmpty()
                emailText = user?.email.orEmpty()
                avatarText = user?.avatarUrl.orEmpty()
                editOpen = true
            }) {
                Text("编辑资料", color = BrandBlue, fontSize = 12.sp)
            }
            TextButton(onClick = {
                oldPassword = ""
                newPassword = ""
                confirmPassword = ""
                passwordOpen = true
            }) {
                Text("修改密码", color = BrandBlue, fontSize = 12.sp)
            }
        }

        Card(
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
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
                    Text(currencyName, color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
                }
                Text(
                    text = "累计充值 ${balance.totalRecharged} 币 · 累计提现 ${balance.totalWithdrawn} 币",
                    color = AppMuted,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(top = 2.dp),
                )
                Text(
                    text = "余额可用于送礼、红包、抽奖、会员和付费直播。",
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
                        !vip.enabled -> "会员功能暂未开放"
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
                                    text = "${pkg.coins} $currencyName",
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

    if (editOpen) {
        AlertDialog(
            onDismissRequest = { if (!savingProfile) editOpen = false },
            title = { Text("编辑资料") },
            text = {
                Column {
                    OutlinedTextField(
                        value = nameText,
                        onValueChange = { nameText = it.take(20) },
                        label = { Text("昵称（1-20 位）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = emailText,
                        onValueChange = { emailText = it.trim() },
                        label = { Text("邮箱") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                    OutlinedTextField(
                        value = avatarText,
                        onValueChange = { avatarText = it.trim() },
                        label = { Text("头像 URL") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                    Text(
                        text = "头像地址可先填图片 URL；头像上传下一步补。",
                        color = AppMuted,
                        fontSize = 11.sp,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    if (savingProfile) return@TextButton
                    savingProfile = true
                    vm.updateProfile(nameText, emailText, avatarText) { ok ->
                        savingProfile = false
                        if (ok) editOpen = false
                    }
                }) {
                    Text(if (savingProfile) "保存中…" else "保存", color = BrandBlue)
                }
            },
            dismissButton = {
                TextButton(onClick = { if (!savingProfile) editOpen = false }) {
                    Text("取消", color = AppMuted)
                }
            },
        )
    }

    if (passwordOpen) {
        AlertDialog(
            onDismissRequest = { if (!savingPassword) passwordOpen = false },
            title = { Text("修改密码") },
            text = {
                Column {
                    OutlinedTextField(
                        value = oldPassword,
                        onValueChange = { oldPassword = it },
                        label = { Text("当前密码") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = newPassword,
                        onValueChange = { newPassword = it },
                        label = {
                            Text(
                                if (features.passwordPolicyEnabled) "新密码（至少 10 位，含大小写字母、数字、符号）"
                                else "新密码（至少 6 位）",
                            )
                        },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                    OutlinedTextField(
                        value = confirmPassword,
                        onValueChange = { confirmPassword = it },
                        label = { Text("确认新密码") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    if (savingPassword) return@TextButton
                    if (newPassword != confirmPassword) {
                        vm.showMessage("两次输入的新密码不一致")
                        return@TextButton
                    }
                    savingPassword = true
                    vm.changePassword(oldPassword, newPassword) { ok ->
                        savingPassword = false
                        if (ok) {
                            passwordOpen = false
                            oldPassword = ""
                            newPassword = ""
                            confirmPassword = ""
                        }
                    }
                }) {
                    Text(if (savingPassword) "提交中…" else "确认修改", color = BrandBlue)
                }
            },
            dismissButton = {
                TextButton(onClick = { if (!savingPassword) passwordOpen = false }) {
                    Text("取消", color = AppMuted)
                }
            },
        )
    }
    if (permOpen) {
        BroadcastPermPanel(vm, onClose = { permOpen = false })
    }
}

private fun formatTime(ms: Long): String {
    if (ms <= 0L) return "-"
    return SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault()).format(Date(ms))
}

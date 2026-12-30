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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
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
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.BroadcastApplication
import kotlinx.coroutines.launch

/**
 * 个人资料页（对齐旧版 ProfileScreen）：
 * 大头像、昵称/用户名、UID、余额、会员状态、注册时间、邮箱、账号状态、开播权限状态卡；
 * 以及编辑资料、修改密码、切换账号、退出登录。
 */
@Composable
fun ProfileScreen(vm: AppViewModel) {
    val user by vm.user.collectAsState()
    val features by vm.features.collectAsState()
    val scope = rememberCoroutineScope()
    var coins by remember { mutableStateOf<Int?>(null) }
    var app by remember { mutableStateOf<BroadcastApplication?>(null) }
    var appLoaded by remember { mutableStateOf(false) }
    var appBusy by remember { mutableStateOf(false) }
    var appMsg by remember { mutableStateOf("") }
    var inputVisible by remember { mutableStateOf(false) }
    var permNote by remember { mutableStateOf("") }
    var editOpen by remember { mutableStateOf(false) }
    var nameText by remember { mutableStateOf("") }
    var emailText by remember { mutableStateOf("") }
    var avatarText by remember { mutableStateOf("") }
    var passwordOpen by remember { mutableStateOf(false) }
    var oldPassword by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var confirmLogoutOpen by remember { mutableStateOf(false) }
    var confirmSwitchOpen by remember { mutableStateOf(false) }

    BackHandler { vm.openMe() }

    LaunchedEffect(Unit) {
        coins = runCatching { vm.api.balance().coins }.getOrNull()
        vm.refreshUser()
    }

    LaunchedEffect(user?.id, user?.permissions) {
        if (user != null && !user!!.canBroadcast) {
            app = runCatching { vm.api.broadcastMy() }.getOrNull()
        }
        appLoaded = true
    }

    fun submitPerm() {
        if (appBusy) return
        appBusy = true
        appMsg = ""
        scope.launch {
            try {
                vm.api.broadcastApply(permNote.trim().ifBlank { null })
                appMsg = "申请已提交，等待管理员审核"
                inputVisible = false
                app = runCatching { vm.api.broadcastMy() }.getOrNull()
                vm.refreshUser()
            } catch (e: Exception) {
                appMsg = vm.humanError(e)
            } finally {
                appBusy = false
            }
        }
    }

    val u = user
    if (u == null) {
        Column(
            modifier = Modifier.fillMaxSize().padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text("未登录", color = AppMuted)
        }
        return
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
            Text("个人资料", color = AppText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        }

        // 头像 + 昵称
        Column(
            modifier = Modifier.fillMaxWidth().padding(vertical = 18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Box(
                modifier = Modifier.size(96.dp).background(BrandRed, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = u.name.ifBlank { u.username }.take(1).uppercase().ifBlank { "?" },
                    color = Color.White,
                    fontSize = 36.sp,
                    fontWeight = FontWeight.Bold,
                )
            }
            Text(
                text = u.name.ifBlank { u.username },
                color = AppText,
                fontSize = 19.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(top = 12.dp),
            )
            Text(
                text = "@${u.username}" + (if (u.isSuperAdmin) " · 管理员" else "") +
                    (if (u.levelBadge.isNotBlank()) " · ${u.levelBadge}" else ""),
                color = AppMuted,
                fontSize = 13.sp,
                modifier = Modifier.padding(top = 4.dp),
            )
            Row(
                modifier = Modifier
                    .padding(top = 10.dp)
                    .background(Color(0xFF141A24), RoundedCornerShape(8.dp))
                    .padding(horizontal = 10.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("UID", color = AppMuted, fontSize = 11.sp)
                Spacer(Modifier.size(8.dp))
                Text(u.id, color = Color(0xFFCBD5E1), fontSize = 11.sp)
            }
        }

        // 资料卡
        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(14.dp),
            colors = CardDefaults.cardColors(containerColor = Color(0xFF141A24)),
        ) {
            Column(Modifier.padding(16.dp)) {
                ProfileRow("余额", coins?.toString()?.plus(" 币") ?: "--")
                ProfileRow("会员", "在「我的」页查看 / 续费")
                ProfileRow("注册时间", formatProfileTime(u.createdAt))
                if (u.email.isNotBlank()) ProfileRow("邮箱", u.email)
                ProfileRow(
                    "账号状态",
                    (if (u.banned) "已封禁" else "正常") + (if (u.muted) " · 已禁言" else ""),
                    color = if (u.banned) Color(0xFFF87171) else Color(0xFF34D399),
                )
            }
        }

        // 开播权限状态卡
        val perm = u.canBroadcast
        val cardColor = when {
            perm -> Color(0xFF0D2118)
            app?.status == "pending" -> Color(0xFF1A1533)
            app?.status == "rejected" -> Color(0xFF230F12)
            else -> Color(0xFF141A24)
        }
        val cardBorder = when {
            perm -> Color(0xFF166534)
            app?.status == "pending" -> Color(0xFF4C3A86)
            app?.status == "rejected" -> Color(0xFF7F1D1D)
            else -> Color(0xFF26314A)
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 14.dp)
                .background(cardColor, RoundedCornerShape(14.dp))
                .padding(16.dp),
        ) {
            when {
                perm -> {
                    Text("✅ 开播权限已开通", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                    Text(
                        "可在首页「开播」进入开播控制台",
                        color = AppMuted,
                        fontSize = 12.sp,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                }
                app?.status == "pending" -> {
                    Text("⏳ 开播权限审批中", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                    Text("申请正在等待管理员处理", color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(top = 6.dp))
                    val noteText = app?.note.orEmpty()
                    if (noteText.isNotBlank()) {
                        Text("留言：$noteText", color = AppMuted, fontSize = 11.sp, modifier = Modifier.padding(top = 6.dp))
                    }
                }
                app?.status == "rejected" -> {
                    Text("❌ 开播申请已拒绝", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                    val reason = app?.rejectReason.orEmpty()
                    Text(
                        if (reason.isNotBlank()) "原因：$reason" else "管理员驳回了你的申请",
                        color = AppMuted,
                        fontSize = 12.sp,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                    Button(
                        onClick = {
                            if (appBusy) return@Button
                            appBusy = true
                            appMsg = ""
                            scope.launch {
                                try {
                                    vm.api.broadcastApply(null)
                                    appMsg = "申请已提交，等待管理员审核"
                                    app = runCatching { vm.api.broadcastMy() }.getOrNull()
                                } catch (e: Exception) {
                                    appMsg = vm.humanError(e)
                                } finally {
                                    appBusy = false
                                }
                            }
                        },
                        enabled = !appBusy,
                        modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandBlue),
                        shape = RoundedCornerShape(10.dp),
                    ) { Text(if (appBusy) "提交中…" else "重新申请", color = Color.White) }
                }
                else -> {
                    Text("⭕ 开播权限未申请", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                    Text("开播需要管理员审批，提交申请后等待开通", color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(top = 6.dp))
                    if (inputVisible) {
                        androidx.compose.material3.OutlinedTextField(
                            value = permNote,
                            onValueChange = { permNote = it.take(255) },
                            label = { Text("申请留言（选填）") },
                            modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                        )
                        Button(
                            onClick = { submitPerm() },
                            enabled = !appBusy,
                            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = BrandBlue),
                            shape = RoundedCornerShape(10.dp),
                        ) { Text(if (appBusy) "提交中…" else "确认提交", color = Color.White) }
                    } else {
                        Button(
                            onClick = { inputVisible = true },
                            modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = BrandBlue),
                            shape = RoundedCornerShape(10.dp),
                        ) { Text("申请开播权限", color = Color.White) }
                    }
                }
            }
            if (appMsg.isNotBlank()) {
                Text(appMsg, color = Color(0xFFFBBF24), fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
            }
        }

        // 编辑资料 / 修改密码 / 切换账号 / 退出登录
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Button(
                onClick = {
                    nameText = u.name
                    emailText = u.email
                    avatarText = u.avatarUrl.orEmpty()
                    editOpen = true
                },
                modifier = Modifier.weight(1f),
                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1E3A8A)),
                shape = RoundedCornerShape(10.dp),
            ) { Text("编辑资料", color = Color.White, fontSize = 13.sp) }
            Button(
                onClick = { passwordOpen = true },
                modifier = Modifier.weight(1f),
                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1E3A8A)),
                shape = RoundedCornerShape(10.dp),
            ) { Text("修改密码", color = Color.White, fontSize = 13.sp) }
        }
        Button(
            onClick = { confirmSwitchOpen = true },
            modifier = Modifier.fillMaxWidth().padding(top = 10.dp).height(44.dp),
            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF101A2E)),
            shape = RoundedCornerShape(12.dp),
        ) { Text("切换账号", color = Color(0xFF93C5FD), fontSize = 13.sp) }
        Button(
            onClick = { confirmLogoutOpen = true },
            modifier = Modifier.fillMaxWidth().padding(top = 10.dp).height(44.dp),
            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
            shape = RoundedCornerShape(12.dp),
        ) { Text("退出登录", color = Color.White, fontSize = 13.sp) }
        Spacer(Modifier.height(30.dp))
    }

    if (editOpen) {
        AlertDialog(
            onDismissRequest = { editOpen = false },
            title = { Text("编辑资料") },
            text = {
                Column {
                    androidx.compose.material3.OutlinedTextField(
                        value = nameText,
                        onValueChange = { nameText = it.take(20) },
                        label = { Text("昵称（1-20 位）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    androidx.compose.material3.OutlinedTextField(
                        value = emailText,
                        onValueChange = { emailText = it.trim() },
                        label = { Text("邮箱") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                    androidx.compose.material3.OutlinedTextField(
                        value = avatarText,
                        onValueChange = { avatarText = it.trim() },
                        label = { Text("头像 URL") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.updateProfile(nameText, emailText, avatarText) { ok ->
                        if (ok) editOpen = false
                    }
                }) { Text("保存", color = BrandBlue) }
            },
            dismissButton = {
                TextButton(onClick = { editOpen = false }) { Text("取消", color = AppMuted) }
            },
        )
    }

    if (passwordOpen) {
        AlertDialog(
            onDismissRequest = { passwordOpen = false },
            title = { Text("修改密码") },
            text = {
                Column {
                    androidx.compose.material3.OutlinedTextField(
                        value = oldPassword,
                        onValueChange = { oldPassword = it },
                        label = { Text("当前密码") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    androidx.compose.material3.OutlinedTextField(
                        value = newPassword,
                        onValueChange = { newPassword = it },
                        label = {
                            Text(
                                if (features.passwordPolicyEnabled) "新密码（至少 10 位，含大小写字母、数字、符号）"
                                else "新密码（至少 6 位）",
                            )
                        },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                    androidx.compose.material3.OutlinedTextField(
                        value = confirmPassword,
                        onValueChange = { confirmPassword = it },
                        label = { Text("确认新密码") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    if (newPassword != confirmPassword) {
                        vm.showMessage("两次输入的新密码不一致")
                        return@TextButton
                    }
                    vm.changePassword(oldPassword, newPassword) { ok ->
                        if (ok) {
                            passwordOpen = false
                            oldPassword = ""
                            newPassword = ""
                            confirmPassword = ""
                        }
                    }
                }) { Text("确认修改", color = BrandBlue) }
            },
            dismissButton = {
                TextButton(onClick = { passwordOpen = false }) { Text("取消", color = AppMuted) }
            },
        )
    }

    if (confirmLogoutOpen) {
        AlertDialog(
            onDismissRequest = { confirmLogoutOpen = false },
            title = { Text("退出登录") },
            text = { Text("确定要退出当前账号吗？") },
            confirmButton = {
                TextButton(onClick = {
                    confirmLogoutOpen = false
                    vm.logout()
                }) { Text("退出", color = BrandRed) }
            },
            dismissButton = {
                TextButton(onClick = { confirmLogoutOpen = false }) { Text("取消", color = AppMuted) }
            },
        )
    }

    if (confirmSwitchOpen) {
        AlertDialog(
            onDismissRequest = { confirmSwitchOpen = false },
            title = { Text("切换账号") },
            text = { Text("将退出当前账号并前往登录页，确认切换？") },
            confirmButton = {
                TextButton(onClick = {
                    confirmSwitchOpen = false
                    vm.logout()
                }) { Text("切换", color = BrandRed) }
            },
            dismissButton = {
                TextButton(onClick = { confirmSwitchOpen = false }) { Text("取消", color = AppMuted) }
            },
        )
    }
}

@Composable
private fun ProfileRow(label: String, value: String, color: Color = AppText) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = AppMuted, fontSize = 13.sp, modifier = Modifier.weight(1f))
        Text(value, color = color, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
    }
}

private fun formatProfileTime(ms: Long): String {
    if (ms <= 0L) return "--"
    return java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", java.util.Locale.getDefault())
        .format(java.util.Date(ms))
}

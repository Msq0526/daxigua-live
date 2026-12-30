package cn.starlive.nativeapp.ui

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.PASSWORD_POLICY_HINT
import cn.starlive.nativeapp.data.passwordMeetsPolicy

@Composable
fun LoginScreen(vm: AppViewModel) {
    var server by rememberSaveable { mutableStateOf(vm.initialServer) }
    var account by rememberSaveable { mutableStateOf(vm.lastAccount) }
    var password by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmNewPassword by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var showServer by rememberSaveable { mutableStateOf(false) }
    val forceChange by vm.forcePasswordChange.collectAsStateWithLifecycle()

    fun submit() {
        if (busy) return
        if (forceChange) {
            if (newPassword != confirmNewPassword) {
                vm.showMessage("两次输入的新密码不一致")
                return
            }
            if (!passwordMeetsPolicy(newPassword)) {
                vm.showMessage("新密码需满足：$PASSWORD_POLICY_HINT")
                return
            }
            busy = true
            vm.forceChangePassword(account, password, newPassword) { ok ->
                busy = false
                if (ok) {
                    newPassword = ""
                    confirmNewPassword = ""
                }
            }
            return
        }
        busy = true
        vm.login(account, password, server) { busy = false }
        // 登录失败时由 VM 的消息条提示；这里延迟解除按钮锁。
        // 成功时页面切换，协程会自然离开。
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .imePadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Spacer(Modifier.height(48.dp))
        Text(
            text = "🍉",
            fontSize = 46.sp,
            modifier = Modifier.pointerInput(Unit) {
                detectTapGestures(onLongPress = { showServer = !showServer })
            },
        )
        Text(
            text = "大西瓜直播",
            color = BrandRed,
            fontSize = 30.sp,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = "一起看直播",
            color = AppMuted,
            fontSize = 13.sp,
            modifier = Modifier.padding(top = 6.dp),
        )
        Spacer(Modifier.height(30.dp))

        if (forceChange) {
            Text(
                text = "当前密码强度不达标，必须先修改密码才能登录",
                color = Color(0xFFFBBF24),
                fontSize = 13.sp,
                modifier = Modifier.padding(bottom = 10.dp),
            )
        }
        if (showServer) {
            OutlinedTextField(
                value = server,
                onValueChange = { server = it.trim() },
                label = { Text("服务地址") },
                placeholder = { Text("https://your-server.com") },
                singleLine = true,
                readOnly = forceChange,
                modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Uri,
                    imeAction = ImeAction.Next,
                    autoCorrectEnabled = false,
                ),
            )
            Spacer(Modifier.height(12.dp))
        }
        OutlinedTextField(
            value = account,
            onValueChange = { account = it.trim() },
            label = { Text("账号 / 邮箱") },
            singleLine = true,
            readOnly = forceChange,
            modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Ascii,
                imeAction = ImeAction.Next,
                autoCorrectEnabled = false,
            ),
        )
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            label = { Text("密码") },
            singleLine = true,
            readOnly = forceChange,
            visualTransformation = PasswordVisualTransformation(),
            modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Password,
                imeAction = if (forceChange) ImeAction.Next else ImeAction.Done,
                autoCorrectEnabled = false,
            ),
            keyboardActions = KeyboardActions(onDone = { if (!forceChange) submit() }),
        )
        if (forceChange) {
            Spacer(Modifier.height(10.dp))
            OutlinedTextField(
                value = newPassword,
                onValueChange = { newPassword = it },
                label = { Text("新密码（至少 10 位，含大小写字母、数字、符号）") },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    imeAction = ImeAction.Next,
                    autoCorrectEnabled = false,
                ),
            )
            Spacer(Modifier.height(10.dp))
            OutlinedTextField(
                value = confirmNewPassword,
                onValueChange = { confirmNewPassword = it },
                label = { Text("确认新密码") },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    imeAction = ImeAction.Done,
                    autoCorrectEnabled = false,
                ),
                keyboardActions = KeyboardActions(onDone = { submit() }),
            )
            Text(
                text = "需满足：$PASSWORD_POLICY_HINT",
                color = AppMuted,
                fontSize = 12.sp,
                modifier = Modifier.padding(top = 6.dp),
            )
        }
        Spacer(Modifier.height(20.dp))

        Button(
            onClick = { submit() },
            modifier = Modifier.fillMaxWidth().height(50.dp),
        ) {
            if (busy) {
                CircularProgressIndicator(
                    modifier = Modifier.height(20.dp),
                    color = MaterialTheme.colorScheme.onPrimary,
                    strokeWidth = 2.dp,
                )
            } else {
                Text(
                    if (forceChange) "修改密码并登录" else "登录",
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }
        Spacer(Modifier.height(4.dp))
        if (forceChange) {
            TextButton(onClick = {
                vm.cancelForcePasswordChange()
                newPassword = ""
                confirmNewPassword = ""
            }) {
                Text("返回登录", color = AppMuted, fontSize = 13.sp)
            }
        } else {
            TextButton(onClick = { vm.openRegister() }) {
                Text("没有账号？注册新账号", color = BrandBlue, fontSize = 13.sp)
            }
        }
        Spacer(Modifier.height(32.dp))
    }
}

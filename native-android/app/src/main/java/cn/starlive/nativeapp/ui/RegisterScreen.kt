package cn.starlive.nativeapp.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.PASSWORD_POLICY_HINT
import cn.starlive.nativeapp.data.passwordMeetsPolicy
import kotlinx.coroutines.launch

@Composable
fun RegisterScreen(vm: AppViewModel) {
    var username by rememberSaveable { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var password2 by remember { mutableStateOf("") }
    var email by rememberSaveable { mutableStateOf("") }
    var emailCode by rememberSaveable { mutableStateOf("") }
    var inviteCode by rememberSaveable { mutableStateOf("") }
    var registrationEnabled by remember { mutableStateOf(true) }
    var emailRequired by remember { mutableStateOf(true) }
    var inviteEnabled by remember { mutableStateOf(true) }
    var passwordPolicyEnabled by remember { mutableStateOf(false) }
    var cooldown by remember { mutableIntStateOf(0) }
    var sendingCode by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    BackHandler { vm.goLogin() }

    LaunchedEffect(Unit) {
        val f = runCatching { vm.api.features() }.getOrNull()
        if (f != null) {
            registrationEnabled = f.optBoolean("registrationEnabled", true)
            emailRequired = f.optBoolean("emailVerifyRequired", true)
            inviteEnabled = f.optBoolean("inviteCodeEnabled", true)
            passwordPolicyEnabled = f.optBoolean("passwordPolicyEnabled", false)
        }
    }

    LaunchedEffect(cooldown) {
        if (cooldown > 0) {
            kotlinx.coroutines.delay(1000)
            cooldown -= 1
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .imePadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 22.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = { vm.goLogin() }) {
                Text("‹ 返回登录", color = AppText)
            }
        }
        Text(
            text = "注册新账号",
            color = AppText,
            fontSize = 26.sp,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = if (registrationEnabled) "注册成功后将自动登录" else "当前暂未开放注册",
            color = AppMuted,
            fontSize = 12.sp,
            modifier = Modifier.padding(top = 6.dp, bottom = 16.dp),
        )

        if (!registrationEnabled) {
            Text(
                text = "当前暂未开放注册，请稍后再试。",
                color = Color(0xFFFBBF24),
                fontSize = 13.sp,
            )
            Spacer(Modifier.height(30.dp))
            return@Column
        }

        OutlinedTextField(
            value = username,
            onValueChange = { username = it.trim() },
            label = { Text("用户名（2-20 位）") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Ascii,
                imeAction = ImeAction.Next,
                autoCorrectEnabled = false,
            ),
        )
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
            value = email,
            onValueChange = { email = it.trim() },
            label = { Text(if (emailRequired) "邮箱（必填）" else "邮箱（选填）") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Email,
                imeAction = ImeAction.Next,
                autoCorrectEnabled = false,
            ),
        )
        if (emailRequired) {
            Spacer(Modifier.height(10.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = emailCode,
                    onValueChange = { emailCode = it.trim() },
                    label = { Text("邮箱验证码") },
                    singleLine = true,
                    modifier = Modifier.weight(1f),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Number,
                        imeAction = ImeAction.Next,
                        autoCorrectEnabled = false,
                    ),
                )
                Spacer(Modifier.width(8.dp))
                TextButton(
                    onClick = {
                        if (sendingCode || cooldown > 0) return@TextButton
                        if (email.isBlank()) {
                            vm.showMessage("请先填写邮箱")
                            return@TextButton
                        }
                        sendingCode = true
                        scope.launch {
                            try {
                                val root = vm.api.sendEmailCode(email)
                                vm.showMessage("验证码已发送，请查收邮箱")
                                cooldown = 60
                            } catch (e: Exception) {
                                vm.showMessage(vm.humanError(e))
                            } finally {
                                sendingCode = false
                            }
                        }
                    },
                    enabled = !sendingCode && cooldown <= 0,
                ) {
                    Text(
                        text = if (cooldown > 0) "${cooldown}s" else if (sendingCode) "发送中" else "发送验证码",
                        color = if (sendingCode || cooldown > 0) AppMuted else BrandBlue,
                        fontSize = 12.sp,
                    )
                }
            }
        }
        if (inviteEnabled) {
            Spacer(Modifier.height(10.dp))
            OutlinedTextField(
                value = inviteCode,
                onValueChange = { inviteCode = it.trim() },
                label = { Text("邀请码（选填）") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Ascii,
                    imeAction = ImeAction.Next,
                    autoCorrectEnabled = false,
                ),
            )
        }
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            label = {
                Text(if (passwordPolicyEnabled) "密码（至少 10 位，含大小写字母、数字、符号）" else "密码（至少 6 位）")
            },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Password,
                imeAction = ImeAction.Next,
                autoCorrectEnabled = false,
            ),
        )
        if (passwordPolicyEnabled) {
            Text(
                text = "需满足：$PASSWORD_POLICY_HINT",
                color = AppMuted,
                fontSize = 12.sp,
                modifier = Modifier.padding(top = 4.dp),
            )
        }
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
            value = password2,
            onValueChange = { password2 = it },
            label = { Text("确认密码") },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Password,
                imeAction = ImeAction.Done,
                autoCorrectEnabled = false,
            ),
        )
        Spacer(Modifier.height(18.dp))
        Button(
            onClick = {
                if (busy) return@Button
                if (password != password2) {
                    vm.showMessage("两次输入的密码不一致")
                    return@Button
                }
                val weak = if (passwordPolicyEnabled) !passwordMeetsPolicy(password) else password.length < 6
                if (weak) {
                    vm.showMessage(
                        if (passwordPolicyEnabled) "密码需满足：$PASSWORD_POLICY_HINT" else "密码至少 6 位",
                    )
                    return@Button
                }
                if (emailRequired && (email.isBlank() || emailCode.isBlank())) {
                    vm.showMessage("请填写邮箱并获取验证码")
                    return@Button
                }
                busy = true
                vm.register(
                    username = username,
                    password = password,
                    email = email,
                    emailCode = emailCode,
                    inviteCode = inviteCode,
                    serverUrl = vm.api.serverUrl,
                ) { busy = false }
            },
            modifier = Modifier.fillMaxWidth().height(50.dp),
        ) {
            if (busy) {
                CircularProgressIndicator(
                    modifier = Modifier.height(20.dp),
                    color = MaterialTheme.colorScheme.onPrimary,
                    strokeWidth = 2.dp,
                )
            } else {
                Text("注册并登录", fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            }
        }
        Spacer(Modifier.height(12.dp))
        Column(
            modifier = Modifier.fillMaxWidth().padding(bottom = 36.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            TextButton(onClick = { vm.goLogin() }) {
                Text("已有账号？返回登录", color = BrandBlue)
            }
        }
    }
}

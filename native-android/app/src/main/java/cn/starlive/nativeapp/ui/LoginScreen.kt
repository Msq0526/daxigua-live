package cn.starlive.nativeapp.ui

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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.AppViewModel

@Composable
fun LoginScreen(vm: AppViewModel) {
    var server by rememberSaveable { mutableStateOf(vm.initialServer) }
    var account by rememberSaveable { mutableStateOf(vm.lastAccount) }
    var password by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }

    fun submit() {
        if (busy) return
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
        )
        Text(
            text = "大西瓜直播",
            color = BrandRed,
            fontSize = 30.sp,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = "Kotlin + Compose 原生客户端",
            color = AppMuted,
            fontSize = 13.sp,
            modifier = Modifier.padding(top = 6.dp),
        )
        Spacer(Modifier.height(30.dp))

        OutlinedTextField(
            value = server,
            onValueChange = { server = it.trim() },
            label = { Text("服务器地址") },
            placeholder = { Text("http://192.168.1.100:3000") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Uri,
                imeAction = ImeAction.Next,
                autoCorrectEnabled = false,
            ),
        )
        Text(
            text = "运行时修改服务器地址，同一个 APK 可连不同站点。",
            color = AppMuted,
            fontSize = 11.sp,
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp, start = 4.dp),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = account,
            onValueChange = { account = it.trim() },
            label = { Text("账号 / 邮箱") },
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
            value = password,
            onValueChange = { password = it },
            label = { Text("密码") },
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
                Text("登录", fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            }
        }
        Spacer(Modifier.height(4.dp))
        TextButton(onClick = { vm.openRegister() }) {
            Text("没有账号？注册新账号", color = BrandBlue, fontSize = 13.sp)
        }
        Spacer(Modifier.height(8.dp))
        Text(
            text = "充值、礼物、付费与私密通话等完整功能后续页面继续迁移；\n当前原生版优先保证登录/注册、开播、观看、聊天和 Bebebus 人脸美颜。",
            color = AppMuted,
            fontSize = 11.sp,
            lineHeight = 16.sp,
            modifier = Modifier.padding(bottom = 32.dp),
        )
    }
}

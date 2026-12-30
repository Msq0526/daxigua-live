package cn.starlive.nativeapp.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.AppViewModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * 开播权限申请弹窗（对齐旧版 RN 的 BroadcastPermPanel / Web BroadcastPermCard）：
 * - 无 broadcast 权限时从首页「申请开播」或「我的」页进入；
 * - 展示 未申请 / 审批中 / 已拒绝(含原因) / 已开通 四种状态；
 * - 已拒绝可填写留言重新申请；审批中每 5s 轮询一次 /broadcast/my；
 * - 审批通过后刷新 /auth/me 并关闭弹窗，首页的开播按钮会自动出现（无需重启 App）。
 */
@Composable
fun BroadcastPermPanel(vm: AppViewModel, onClose: () -> Unit) {
    val scope = rememberCoroutineScope()
    val user by vm.user.collectAsState()
    var app by remember { mutableStateOf<cn.starlive.nativeapp.data.BroadcastApplication?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    var messageWarn by remember { mutableStateOf(false) }

    val approvedNow = app?.status == "approved" || user?.canBroadcast == true

    suspend fun load(): cn.starlive.nativeapp.data.BroadcastApplication? {
        val r = runCatching { vm.api.broadcastMy() }.getOrNull()
        app = r
        return r
    }

    LaunchedEffect(Unit) {
        load()
        loaded = true
    }

    // 审批中轮询：管理员在后台通过后，这里自动刷新权限并提示已开通
    LaunchedEffect(app?.status) {
        if (app?.status != "pending") return@LaunchedEffect
        while (true) {
            delay(5000)
            val r = runCatching { vm.api.broadcastMy() }.getOrNull()
            if (r != null) {
                app = r
                if (r.status != "pending") break
            }
        }
    }

    LaunchedEffect(app?.status) {
        if (app?.status == "approved") {
            vm.refreshUser()
            message = "申请已通过，开播权限已开通"
            messageWarn = false
        }
    }

    fun submit() {
        if (busy) return
        busy = true
        message = ""
        messageWarn = false
        scope.launch {
            try {
                vm.api.broadcastApply(note.trim().ifBlank { null })
                message = "申请已提交，等待管理员审核"
                messageWarn = false
                note = ""
                scope.launch {
                    val r = runCatching { vm.api.broadcastMy() }.getOrNull()
                    if (r != null) app = r
                }
            } catch (e: Exception) {
                messageWarn = true
                message = vm.humanError(e)
            } finally {
                busy = false
            }
        }
    }

    AlertDialog(
        onDismissRequest = { if (!busy) onClose() },
        title = { Text("开播权限") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "开播需要管理员审批，提交申请后请耐心等待。",
                    color = AppMuted,
                    fontSize = 12.sp,
                )
                if (!loaded) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 20.dp),
                        horizontalArrangement = Arrangement.Center,
                    ) {
                        CircularProgressIndicator(modifier = Modifier.height(22.dp), color = BrandBlue, strokeWidth = 2.dp)
                    }
                } else {
                    val status = app?.status
                    when {
                        approvedNow -> {
                            Surface(
                                color = Color(0xFF0D2118),
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(Modifier.padding(14.dp)) {
                                    Text("✅ 已开通", color = AppText, fontSize = 15.sp, fontWeight = FontWeight.Bold)
                                    Text(
                                        "关闭本弹窗后在首页点「开播」即可进入开播控制台。",
                                        color = AppMuted,
                                        fontSize = 12.sp,
                                        modifier = Modifier.padding(top = 6.dp),
                                    )
                                }
                            }
                        }
                        status == "pending" -> {
                            Surface(
                                color = Color(0xFF1A1533),
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(Modifier.padding(14.dp)) {
                                    Text("⏳ 审批中", color = AppText, fontSize = 15.sp, fontWeight = FontWeight.Bold)
                                    Text(
                                        "申请正在等待管理员处理；审批通过后这里会自动提示。",
                                        color = AppMuted,
                                        fontSize = 12.sp,
                                        modifier = Modifier.padding(top = 6.dp),
                                    )
                                    if (!app?.note.isNullOrBlank()) {
                                        Text(
                                            "留言：${app?.note}",
                                            color = AppMuted,
                                            fontSize = 11.sp,
                                            modifier = Modifier.padding(top = 6.dp),
                                        )
                                    }
                                }
                            }
                        }
                        status == "rejected" -> {
                            Surface(
                                color = Color(0xFF230F12),
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(Modifier.padding(14.dp)) {
                                    Text("❌ 已拒绝", color = AppText, fontSize = 15.sp, fontWeight = FontWeight.Bold)
                                    Text(
                                        if (!app?.rejectReason.isNullOrBlank()) "原因：${app?.rejectReason}" else "管理员驳回了你的申请",
                                        color = AppMuted,
                                        fontSize = 12.sp,
                                        modifier = Modifier.padding(top = 6.dp),
                                    )
                                }
                            }
                            OutlinedTextField(
                                value = note,
                                onValueChange = { note = it.take(255) },
                                label = { Text("重新申请留言（选填）") },
                                placeholder = { Text("例如：想开播唱歌 / 游戏直播…") },
                                minLines = 2,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        else -> {
                            OutlinedTextField(
                                value = note,
                                onValueChange = { note = it.take(255) },
                                label = { Text("申请留言（选填，供管理员参考）") },
                                placeholder = { Text("例如：想开播唱歌 / 游戏直播…") },
                                minLines = 2,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
                if (message.isNotBlank()) {
                    Text(
                        text = message,
                        color = if (messageWarn) Color(0xFFFBBF24) else Color(0xFF34D399),
                        fontSize = 12.sp,
                    )
                }
            }
        },
        confirmButton = {
            when {
                approvedNow -> TextButton(onClick = onClose) { Text("去开播", color = BrandBlue) }
                app?.status == "pending" || !loaded -> {
                    TextButton(onClick = onClose, enabled = !busy) { Text("关闭", color = AppMuted) }
                }
                else -> {
                    Button(
                        onClick = { submit() },
                        enabled = !busy,
                        colors = ButtonDefaults.buttonColors(containerColor = BrandBlue),
                        shape = RoundedCornerShape(10.dp),
                    ) {
                        if (busy) {
                            CircularProgressIndicator(
                                modifier = Modifier.height(18.dp).width(18.dp),
                                color = Color.White,
                                strokeWidth = 2.dp,
                            )
                            Spacer(Modifier.width(8.dp))
                        }
                        Text(
                            if (app?.status == "rejected") "重新申请" else "提交申请",
                            color = Color.White,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onClose, enabled = !busy) { Text("关闭", color = AppMuted) }
        },
    )
}

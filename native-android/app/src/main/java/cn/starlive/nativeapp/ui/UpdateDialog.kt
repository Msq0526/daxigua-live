package cn.starlive.nativeapp.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.data.AppUpdateUi

/** 应用内升级弹层：下载 → 校验 → 调起系统安装器。普通应用无法静默安装，最终仍需用户点系统「安装」。 */
@Composable
fun UpdateDialog(
    ui: AppUpdateUi,
    onLater: () -> Unit,
    onDownload: () -> Unit,
    onInstall: () -> Unit,
) {
    val ready = !ui.downloading && ui.readyPath != null
    AlertDialog(
        onDismissRequest = { if (!ui.downloading) onLater() },
        title = { Text("发现新版本 v${ui.version}") },
        text = {
            Column(Modifier.fillMaxWidth()) {
                Text(
                    text = "安装包大小：${formatSize(ui.sizeBytes)}",
                    color = AppMuted,
                    fontSize = 13.sp,
                )
                if (ui.downloading) {
                    Text(
                        text = "正在下载 ${ui.progress}%",
                        color = AppText,
                        fontSize = 13.sp,
                        modifier = Modifier.padding(top = 12.dp, bottom = 8.dp),
                    )
                    LinearProgressIndicator(
                        progress = { (ui.progress.coerceIn(0, 100)) / 100f },
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else if (ready) {
                    Text(
                        text = "安装包已下载，请点击安装完成升级。",
                        color = AppText,
                        fontSize = 13.sp,
                        modifier = Modifier.padding(top = 12.dp),
                    )
                } else {
                    Text(
                        text = "更新后即可使用新功能和更稳定的播放体验。",
                        color = AppText,
                        fontSize = 13.sp,
                        modifier = Modifier.padding(top = 12.dp),
                    )
                }
                if (ui.error.isNotBlank()) {
                    Text(
                        text = ui.error,
                        color = Color(0xFFFF6B6B),
                        fontSize = 12.sp,
                        modifier = Modifier.padding(top = 10.dp),
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = { if (ready) onInstall() else onDownload() },
                enabled = !ui.downloading,
            ) {
                Text(
                    text = when {
                        ui.downloading -> "下载中"
                        ready -> "安装"
                        else -> "立即更新"
                    },
                    color = if (ui.downloading) AppMuted else BrandRed,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onLater, enabled = !ui.downloading) {
                Text("稍后", color = AppMuted)
            }
        },
    )
}

private fun formatSize(bytes: Long): String {
    if (bytes <= 0) return "未知大小"
    if (bytes >= 1L shl 20) return "%.1f MB".format(bytes.toDouble() / (1L shl 20))
    if (bytes >= 1L shl 10) return "%.0f KB".format(bytes.toDouble() / (1L shl 10))
    return "$bytes B"
}

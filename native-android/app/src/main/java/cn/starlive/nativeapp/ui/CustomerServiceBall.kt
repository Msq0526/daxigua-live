package cn.starlive.nativeapp.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.AppViewModel
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter

/**
 * 全站客服悬浮球（对齐旧 RN / Web 客服入口）：
 * - 主页面右下角常驻，开播 / 观看 / 二级页面不显示；
 * - 点击打开客服中心：优先使用后台上传的客服二维码，没有时用客服 QQ 本地生成；
 * - QQ、工作时间和二维码全部来自公开配置，未配置时明确显示「客服暂未上线」。
 */
@Composable
fun CustomerServiceBall(vm: AppViewModel, modifier: Modifier = Modifier) {
    var open by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var qq by remember { mutableStateOf("") }
    var hours by remember { mutableStateOf("9:00-24:00") }
    var qr by remember { mutableStateOf<ImageBitmap?>(null) }
    var customQr by remember { mutableStateOf(false) }

    LaunchedEffect(open) {
        if (!open) return@LaunchedEffect
        loading = true
        qr = null
        customQr = false
        try {
            val cfg = vm.api.publicConfig()
            qq = cfg.optString("customerServiceQq").trim()
            hours = cfg.optString("customerServiceHours").trim().ifBlank { "9:00-24:00" }
            val bytes = runCatching { vm.api.customerServiceQr() }.getOrNull()
            if (bytes != null) {
                val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                if (bmp != null) {
                    qr = bmp.asImageBitmap()
                    customQr = true
                }
            }
            if (qr == null && qq.isNotBlank()) {
                qr = makeQrBitmap(qq).asImageBitmap()
            }
        } catch (_: Exception) {
            // 配置拉取失败也保留悬浮球，弹窗显示客服暂未上线
        } finally {
            loading = false
        }
    }

    Box(
        modifier = modifier
            .size(52.dp)
            .background(Color(0xD90F1520), CircleShape)
            .border(1.dp, Color(0x8060A5FA), CircleShape)
            .clickable { open = true },
        contentAlignment = Alignment.Center,
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text("💬", fontSize = 20.sp)
            Text("客服", color = Color(0xFFCBD5E1), fontSize = 8.sp)
        }
    }

    if (open) {
        AlertDialog(
            onDismissRequest = { open = false },
            title = { Text("💬 客服中心") },
            text = {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    when {
                        loading -> {
                            Box(
                                modifier = Modifier.padding(vertical = 36.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                CircularProgressIndicator(color = BrandBlue)
                            }
                        }
                        qr != null -> {
                            Box(
                                modifier = Modifier
                                    .background(Color.White, RoundedCornerShape(12.dp))
                                    .padding(8.dp),
                            ) {
                                Image(
                                    bitmap = qr!!,
                                    contentDescription = "客服二维码",
                                    modifier = Modifier.size(200.dp),
                                )
                            }
                            Text(
                                text = if (customQr) "扫码联系客服" else "扫码添加客服 QQ",
                                color = AppText,
                                fontSize = 14.sp,
                                modifier = Modifier.padding(top = 12.dp),
                            )
                            if (!customQr && qq.isNotBlank()) {
                                Text(
                                    text = "客服 QQ：$qq",
                                    color = BrandBlue,
                                    fontSize = 14.sp,
                                    modifier = Modifier.padding(top = 4.dp),
                                )
                            }
                        }
                        else -> {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 36.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text("客服暂未上线", color = AppMuted, fontSize = 14.sp)
                            }
                        }
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 14.dp),
                        horizontalArrangement = androidx.compose.foundation.layout.Arrangement.Center,
                    ) {
                        Text("工作时间 $hours", color = AppMuted, fontSize = 11.sp)
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { open = false }) {
                    Text("关闭", color = BrandBlue)
                }
            },
        )
    }
}

private fun makeQrBitmap(text: String, size: Int = 480): Bitmap {
    val hints = mapOf(EncodeHintType.MARGIN to 1)
    val matrix = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, size, size, hints)
    val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    for (y in 0 until size) {
        for (x in 0 until size) {
            bitmap.setPixel(x, y, if (matrix[x, y]) android.graphics.Color.BLACK else android.graphics.Color.WHITE)
        }
    }
    return bitmap
}

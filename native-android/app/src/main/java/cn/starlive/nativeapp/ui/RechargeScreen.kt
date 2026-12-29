package cn.starlive.nativeapp.ui

import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.Balance
import cn.starlive.nativeapp.data.ManualPayment
import cn.starlive.nativeapp.data.PaymentOrder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.URL

@Composable
fun RechargeScreen(vm: AppViewModel) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var providers by remember { mutableStateOf<List<String>>(emptyList()) }
    var provider by remember { mutableStateOf("") }
    var config by remember { mutableStateOf(JSONObject()) }
    var balance by remember { mutableStateOf(Balance()) }
    var orders by remember { mutableStateOf<List<PaymentOrder>>(emptyList()) }
    var selectedCoins by remember { mutableIntStateOf(1000) }
    var creating by remember { mutableStateOf(false) }
    var manual by remember { mutableStateOf<ManualPayment?>(null) }
    var claimTarget by remember { mutableStateOf<PaymentOrder?>(null) }
    var claimText by remember { mutableStateOf("") }
    var busyOrder by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }

    val rate = config.optInt("coinRatio", 100).takeIf { it > 0 } ?: 100
    val currencyName = config.optString("currencyName", "星币").ifBlank { "星币" }

    BackHandler { vm.openMe() }

    suspend fun loadData() {
        loading = true
        try {
            providers = vm.api.paymentProviders()
            config = vm.api.publicConfig()
            balance = vm.api.balance()
            orders = vm.api.paymentOrders()
            if (provider.isBlank()) {
                provider = if (providers.contains("manual")) "manual" else providers.firstOrNull().orEmpty()
            }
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
            TextButton(onClick = { vm.openMe() }) {
                Text("‹ 返回", color = AppText)
            }
            Text("充值", color = AppText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        }

        Card(
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            shape = RoundedCornerShape(18.dp),
            colors = CardDefaults.cardColors(containerColor = AppSurface),
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp)) {
                Text("当前余额", color = AppMuted, fontSize = 12.sp)
                Row(verticalAlignment = Alignment.Bottom) {
                    Text("${balance.coins}", color = Color(0xFFFBBF24), fontSize = 30.sp, fontWeight = FontWeight.Bold)
                    Spacer(Modifier.width(5.dp))
                    Text(currencyName, color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
                }
                Text(
                    text = "1 元 = $rate $currencyName，实际以服务端费率为准。",
                    color = AppMuted,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }

        Text("选择充值金额", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 16.dp))
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            listOf(100, 500, 1000, 2000, 5000).forEach { c ->
                FilterChip(
                    selected = selectedCoins == c,
                    onClick = { selectedCoins = c },
                    label = { Text("$c", fontSize = 11.sp) },
                    colors = FilterChipDefaults.filterChipColors(
                        selectedContainerColor = BrandRed,
                        selectedLabelColor = Color.White,
                    ),
                )
            }
        }
        Text(
            text = "应付 ¥${"%.2f".format(selectedCoins.toDouble() / rate)} · 到账 $selectedCoins $currencyName",
            color = Color(0xFFFBBF24),
            fontSize = 12.sp,
            modifier = Modifier.padding(top = 2.dp),
        )

        Text("支付方式", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 14.dp))
        if (providers.isEmpty()) {
            Surface(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                color = AppSurface,
                shape = RoundedCornerShape(14.dp),
            ) {
                Column(Modifier.padding(14.dp)) {
                    Text("暂时没有可用的充值渠道", color = Color(0xFFFBBF24), fontSize = 13.sp)
                    Text(
                        text = "请到网页端充值，或联系管理员在后台配置收款码/支付网关。",
                        color = AppMuted,
                        fontSize = 11.sp,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
            }
        } else {
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                providers.forEach { p ->
                    FilterChip(
                        selected = provider == p,
                        onClick = { provider = p },
                        label = { Text(providerLabel(p), fontSize = 11.sp) },
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = BrandBlue,
                            selectedLabelColor = Color.White,
                        ),
                    )
                }
            }
        }

        Button(
            onClick = {
                if (creating || provider.isBlank() || providers.isEmpty()) return@Button
                creating = true
                manual = null
                scope.launch {
                    try {
                        val created = vm.api.createPaymentOrder(selectedCoins, provider)
                        if (provider == "manual") {
                            val p = runCatching { JSONObject(created.payPayload) }.getOrNull() ?: JSONObject()
                            manual = ManualPayment(
                                orderId = created.orderId,
                                remarkCode = p.optString("remarkCode", created.remarkCode),
                                amount = p.optDouble("amount", created.amount),
                                coins = p.optInt("coins", created.coins),
                                qrAlipay = p.optString("qrAlipay"),
                                qrWechat = p.optString("qrWechat"),
                                tip = p.optString("tip", config.optString("manualPayTip")),
                                currencyName = p.optString("currencyName", currencyName),
                            )
                        } else if (created.payType == "url" && created.payPayload.isNotBlank()) {
                            runCatching {
                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(created.payPayload)))
                            }
                            vm.showMessage("已创建订单，请在浏览器完成支付")
                        } else {
                            vm.showMessage("已创建订单 ${created.orderId}，该支付方式请按渠道提示完成支付")
                        }
                        orders = vm.api.paymentOrders()
                        balance = vm.api.balance()
                    } catch (e: Exception) {
                        vm.showMessage(vm.humanError(e))
                    } finally {
                        creating = false
                    }
                }
            },
            enabled = !creating && providers.isNotEmpty() && provider.isNotBlank(),
            modifier = Modifier.fillMaxWidth().height(48.dp).padding(top = 4.dp),
            colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
            shape = RoundedCornerShape(14.dp),
        ) {
            if (creating) {
                CircularProgressIndicator(modifier = Modifier.size(18.dp), color = Color.White, strokeWidth = 2.dp)
            } else {
                Text("创建订单", color = Color.White, fontWeight = FontWeight.SemiBold)
            }
        }

        manual?.let { info ->
            Card(
                modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = AppSurface),
            ) {
                Column(Modifier.fillMaxWidth().padding(16.dp)) {
                    Text("收款码转账", color = AppText, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                    Text(
                        text = "应付 ¥${"%.2f".format(info.amount)} · 到账 ${info.coins} ${info.currencyName.ifBlank { currencyName }}",
                        color = Color(0xFFFBBF24),
                        fontSize = 13.sp,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                    Text(
                        text = "转账备注码：${info.remarkCode}",
                        color = BrandRed,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                    Text(
                        text = "请在转账备注里填写上面这串备注码，到账后由管理员确认。",
                        color = AppMuted,
                        fontSize = 11.sp,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                    if (info.tip.isNotBlank()) {
                        Text(info.tip, color = AppMuted, fontSize = 11.sp, modifier = Modifier.padding(top = 4.dp))
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                        horizontalArrangement = Arrangement.Center,
                    ) {
                        if (info.qrAlipay.isNotBlank()) {
                            QrImage(url = info.qrAlipay, baseUrl = vm.api.serverUrl, label = "支付宝收款码")
                        }
                        if (info.qrAlipay.isNotBlank() && info.qrWechat.isNotBlank()) {
                            Spacer(Modifier.width(16.dp))
                        }
                        if (info.qrWechat.isNotBlank()) {
                            QrImage(url = info.qrWechat, baseUrl = vm.api.serverUrl, label = "微信收款码")
                        }
                    }
                    if (info.qrAlipay.isBlank() && info.qrWechat.isBlank()) {
                        Text("收款码暂未配置，请稍后再试或联系客服。", color = Color(0xFFFBBF24), fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
                    }
                    OutlinedTextField(
                        value = claimText,
                        onValueChange = { claimText = it },
                        label = { Text("付款说明 / 交易号（选填）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                    Button(
                        onClick = {
                            if (busyOrder.isNotBlank()) return@Button
                            busyOrder = info.orderId
                            scope.launch {
                                try {
                                    vm.api.claimPayment(info.orderId, claimText)
                                    vm.showMessage("已提交，等待管理员核对到账")
                                    manual = null
                                    claimText = ""
                                    orders = vm.api.paymentOrders()
                                } catch (e: Exception) {
                                    vm.showMessage(vm.humanError(e))
                                } finally {
                                    busyOrder = ""
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth().height(44.dp).padding(top = 6.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                        shape = RoundedCornerShape(12.dp),
                        enabled = busyOrder.isBlank(),
                    ) {
                        Text(if (busyOrder.isNotBlank()) "提交中…" else "我已完成转账", color = Color.White)
                    }
                }
            }
        }

        Text("我的充值订单", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 18.dp))
        if (loading) {
            CircularProgressIndicator(modifier = Modifier.padding(top = 12.dp).size(22.dp), color = BrandRed, strokeWidth = 2.dp)
        }
        orders.forEach { order ->
            Surface(
                modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                color = AppSurface,
                shape = RoundedCornerShape(14.dp),
            ) {
                Column(Modifier.fillMaxWidth().padding(12.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                text = "¥${"%.2f".format(order.amount)} → ${order.coins} $currencyName",
                                color = AppText,
                                fontSize = 13.sp,
                            )
                            Text(
                                text = "${providerLabel(order.provider)} · ${orderStatusLabel(order.status)}",
                                color = if (order.status == "paid") Color(0xFF4ADE80) else AppMuted,
                                fontSize = 11.sp,
                                modifier = Modifier.padding(top = 2.dp),
                            )
                        }
                        if (order.status == "pending" && order.provider == "manual") {
                            TextButton(onClick = {
                                claimTarget = order
                                claimText = ""
                            }) {
                                Text("补交转账信息", color = BrandBlue, fontSize = 11.sp)
                            }
                        } else if (order.status == "pending" && order.provider != "manual") {
                            TextButton(
                                onClick = {
                                    if (busyOrder.isNotBlank()) return@TextButton
                                    busyOrder = order.orderId
                                    scope.launch {
                                        try {
                                            val r = vm.api.syncPayment(order.orderId)
                                            if (r.optString("status") == "paid") {
                                                vm.showMessage("充值成功，已到账 ${r.optInt("coins")} $currencyName")
                                                balance = vm.api.balance()
                                            } else {
                                                vm.showMessage("订单还未到账，请稍后再试")
                                            }
                                            orders = vm.api.paymentOrders()
                                        } catch (e: Exception) {
                                            vm.showMessage(vm.humanError(e))
                                        } finally {
                                            busyOrder = ""
                                        }
                                    }
                                },
                                enabled = busyOrder.isBlank(),
                            ) {
                                Text("同步订单", color = BrandBlue, fontSize = 11.sp)
                            }
                        }
                    }
                    if (order.remarkCode.isNotBlank()) {
                        Text("备注码 ${order.remarkCode}", color = AppMuted, fontSize = 10.sp, modifier = Modifier.padding(top = 4.dp))
                    }
                    if (order.orderId.isNotBlank()) {
                        Text(order.orderId, color = AppMuted.copy(alpha = 0.7f), fontSize = 9.sp, modifier = Modifier.padding(top = 2.dp))
                    }
                }
            }
        }

        Spacer(Modifier.height(18.dp))
        Text(
            text = "充值订单为异步到账；收款码渠道需管理员核对，支付网关渠道可点击同步订单。",
            color = AppMuted,
            fontSize = 11.sp,
            modifier = Modifier.padding(bottom = 30.dp),
        )
    }

    claimTarget?.let { order ->
        AlertDialog(
            onDismissRequest = { if (busyOrder.isBlank()) claimTarget = null },
            title = { Text("补交转账信息") },
            text = {
                Column {
                    Text("订单 ${order.orderId}", color = AppMuted, fontSize = 11.sp)
                    Text("应付 ¥${"%.2f".format(order.amount)} · 备注码 ${order.remarkCode}", color = AppMuted, fontSize = 11.sp, modifier = Modifier.padding(top = 4.dp))
                    OutlinedTextField(
                        value = claimText,
                        onValueChange = { claimText = it },
                        label = { Text("付款说明 / 交易号（选填）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        if (busyOrder.isNotBlank()) return@TextButton
                        busyOrder = order.orderId
                        scope.launch {
                            try {
                                vm.api.claimPayment(order.orderId, claimText)
                                vm.showMessage("已提交，等待管理员核对到账")
                                claimTarget = null
                                claimText = ""
                                orders = vm.api.paymentOrders()
                            } catch (e: Exception) {
                                vm.showMessage(vm.humanError(e))
                            } finally {
                                busyOrder = ""
                            }
                        }
                    },
                ) {
                    Text(if (busyOrder.isNotBlank()) "提交中…" else "提交", color = BrandBlue)
                }
            },
            dismissButton = {
                TextButton(onClick = { if (busyOrder.isBlank()) claimTarget = null }) {
                    Text("取消", color = AppMuted)
                }
            },
        )
    }
}

@Composable
private fun QrImage(url: String, baseUrl: String, label: String) {
    var bitmap by remember(url) { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember(url) { mutableStateOf(false) }

    LaunchedEffect(url) {
        failed = false
        bitmap = runCatching {
            withContext(Dispatchers.IO) {
                val bytes = if (url.startsWith("data:")) {
                    Base64.decode(url.substringAfter(","), Base64.DEFAULT)
                } else {
                    val full = if (url.startsWith("http://") || url.startsWith("https://")) {
                        url
                    } else {
                        baseUrl.trimEnd('/') + "/" + url.trimStart('/')
                    }
                    URL(full).openStream().use { it.readBytes() }
                }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
            }
        }.getOrNull()
        failed = bitmap == null
    }

    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Box(
            modifier = Modifier.size(132.dp),
            contentAlignment = Alignment.Center,
        ) {
            bitmap?.let {
                Image(bitmap = it, contentDescription = label, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize())
            } ?: if (failed) {
                Text("加载失败", color = AppMuted, fontSize = 10.sp)
            } else {
                CircularProgressIndicator(modifier = Modifier.size(20.dp), color = BrandRed, strokeWidth = 2.dp)
            }
        }
        Text(label, color = AppMuted, fontSize = 10.sp, modifier = Modifier.padding(top = 2.dp))
    }
}

private fun providerLabel(id: String): String = when (id) {
    "manual" -> "收款码"
    "epay" -> "易支付"
    "localpay" -> "本地易支付"
    "alipay" -> "支付宝"
    "wechat" -> "微信支付"
    "stripe" -> "Stripe"
    "mock" -> "测试支付"
    else -> id
}

private fun orderStatusLabel(status: String): String = when (status) {
    "pending" -> "待支付"
    "pending_review" -> "待核对"
    "paid" -> "已到账"
    "failed" -> "失败"
    "refunded" -> "已退款"
    "expired" -> "已过期"
    else -> status
}

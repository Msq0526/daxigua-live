package cn.starlive.nativeapp.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.Balance
import kotlinx.coroutines.launch
import org.json.JSONObject
import kotlin.math.floor
import kotlin.math.roundToInt

@Composable
fun WithdrawScreen(vm: AppViewModel) {
    val scope = rememberCoroutineScope()
    var balance by remember { mutableStateOf(Balance()) }
    var config by remember { mutableStateOf(JSONObject()) }
    var payeeId by remember { mutableStateOf("") }
    var payeeName by remember { mutableStateOf("") }
    var amountText by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }
    var savingAccount by remember { mutableStateOf(false) }
    var submitting by remember { mutableStateOf(false) }

    val currency = config.optString("currencyName", "星币").ifBlank { "星币" }
    val rate = config.optInt("coinRatio", 100).coerceAtLeast(1)
    val minWithdraw = config.optInt("minWithdrawal", 10).coerceAtLeast(1)
    val feeRate = config.optInt("withdrawalFee", 20).coerceIn(0, 100)

    BackHandler { vm.openMe() }

    suspend fun loadData() {
        loading = true
        try {
            balance = vm.api.balance()
            config = vm.api.publicConfig()
            val (id, name) = vm.api.withdrawalAccount()
            payeeId = id
            payeeName = name
        } catch (e: Exception) {
            vm.showMessage(vm.humanError(e))
        } finally {
            loading = false
        }
    }

    LaunchedEffect(Unit) { loadData() }

    val amount = amountText.toIntOrNull() ?: 0
    val amountFen = if (amount > 0) floor(amount * 100.0 / rate).toInt() else 0
    val feeFen = (amountFen * feeRate / 100.0).roundToInt()
    val netFen = (amountFen - feeFen).coerceAtLeast(0)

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
            Text("提现", color = AppText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        }

        Card(
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            shape = RoundedCornerShape(18.dp),
            colors = CardDefaults.cardColors(containerColor = AppSurface),
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp)) {
                Text("可提现余额", color = AppMuted, fontSize = 12.sp)
                Row(verticalAlignment = Alignment.Bottom) {
                    Text("${balance.coins}", color = Color(0xFFFBBF24), fontSize = 30.sp, fontWeight = FontWeight.Bold)
                    Spacer(Modifier.width(5.dp))
                    Text(currency, color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
                }
                Text(
                    text = "最低提现 $minWithdraw $currency · 手续费 $feeRate% · 1 元 = $rate $currency",
                    color = AppMuted,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(top = 2.dp),
                )
                Text(
                    text = "提现申请提交后进入待审核，审核通过后按收款账户打款。",
                    color = AppMuted.copy(alpha = 0.8f),
                    fontSize = 11.sp,
                    modifier = Modifier.padding(top = 6.dp),
                )
            }
        }

        Text("收款账户", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 16.dp))
        OutlinedTextField(
            value = payeeId,
            onValueChange = { payeeId = it.trim() },
            label = { Text("支付宝账号 / 微信 / 银行卡号") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
        )
        OutlinedTextField(
            value = payeeName,
            onValueChange = { payeeName = it.trim() },
            label = { Text("收款人姓名") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
        )
        TextButton(
            onClick = {
                if (savingAccount) return@TextButton
                if (payeeId.isBlank()) {
                    vm.showMessage("请填写收款账号")
                    return@TextButton
                }
                savingAccount = true
                scope.launch {
                    try {
                        vm.api.setWithdrawalAccount(payeeId, payeeName)
                        vm.showMessage("收款账户已保存")
                    } catch (e: Exception) {
                        vm.showMessage(vm.humanError(e))
                    } finally {
                        savingAccount = false
                    }
                }
            },
            enabled = !savingAccount,
        ) {
            Text(if (savingAccount) "保存中…" else "保存收款账户", color = BrandBlue, fontSize = 12.sp)
        }

        Text("提现金额", color = AppText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 6.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = amountText,
                onValueChange = { amountText = it.filter { ch -> ch.isDigit() }.take(9) },
                label = { Text("提现$currency") },
                singleLine = true,
                modifier = Modifier.weight(1f),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            )
            Spacer(Modifier.width(8.dp))
            TextButton(onClick = { amountText = balance.coins.toString() }) {
                Text("全部", color = BrandBlue, fontSize = 12.sp)
            }
        }
        Text(
            text = "到账约 ¥${"%.2f".format(amountFen / 100.0)} · 手续费 ¥${"%.2f".format(feeFen / 100.0)} · 预计到账 ¥${"%.2f".format(netFen / 100.0)}",
            color = Color(0xFFFBBF24),
            fontSize = 12.sp,
            modifier = Modifier.padding(top = 2.dp),
        )
        Button(
            onClick = {
                if (submitting) return@Button
                val value = amountText.toIntOrNull()
                if (value == null || value < minWithdraw) {
                    vm.showMessage("最低提现 $minWithdraw $currency")
                    return@Button
                }
                if (value > balance.coins) {
                    vm.showMessage("提现金额不能超过可用余额")
                    return@Button
                }
                if (payeeId.isBlank()) {
                    vm.showMessage("请先填写收款账户")
                    return@Button
                }
                submitting = true
                scope.launch {
                    try {
                        vm.api.setWithdrawalAccount(payeeId, payeeName)
                        val id = vm.api.requestWithdrawal(value)
                        vm.showMessage("提现申请已提交，单号 $id，等待审核")
                        amountText = ""
                        balance = vm.api.balance()
                    } catch (e: Exception) {
                        vm.showMessage(vm.humanError(e))
                    } finally {
                        submitting = false
                    }
                }
            },
            enabled = !submitting && !loading,
            modifier = Modifier.fillMaxWidth().height(48.dp).padding(top = 6.dp),
            colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
            shape = RoundedCornerShape(14.dp),
        ) {
            if (submitting) {
                CircularProgressIndicator(modifier = Modifier.height(18.dp), color = Color.White, strokeWidth = 2.dp)
            } else {
                Text("申请提现", color = Color.White, fontWeight = FontWeight.SemiBold)
            }
        }

        Spacer(Modifier.height(18.dp))
        Text(
            text = "提现受最低金额、手续费、充值冷却和每日限额规则限制；失败时按服务端提示处理。审核进度请到网页端查看。",
            color = AppMuted,
            fontSize = 11.sp,
            modifier = Modifier.padding(bottom = 30.dp),
        )
    }
}

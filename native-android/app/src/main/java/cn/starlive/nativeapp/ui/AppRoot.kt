package cn.starlive.nativeapp.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cn.starlive.nativeapp.AppScreen
import cn.starlive.nativeapp.AppViewModel
import kotlinx.coroutines.delay

@Composable
fun AppRoot(vm: AppViewModel) {
    val booting by vm.booting.collectAsStateWithLifecycle()
    val screen by vm.screen.collectAsStateWithLifecycle()
    val message by vm.message.collectAsStateWithLifecycle()
    val features by vm.features.collectAsStateWithLifecycle()
    val updateUi by vm.updateUi.collectAsStateWithLifecycle()
    val showCustomerService = !booting && (
        screen is AppScreen.Home ||
            screen is AppScreen.Vod ||
            screen is AppScreen.Moments ||
            screen is AppScreen.Rank ||
            screen is AppScreen.Me
        )

    LaunchedEffect(screen) {
        if (screen is AppScreen.Home) vm.refreshFeatures()
    }

    // 后台关闭的功能即使有历史入口也不允许停留在对应页面。
    LaunchedEffect(screen, features) {
        when {
            screen is AppScreen.Moments && !features.momentsEnabled -> vm.goHome()
            screen is AppScreen.Vod && !features.vodEnabled -> vm.goHome()
        }
    }

    LaunchedEffect(message) {
        if (message != null) {
            delay(4200)
            vm.clearMessage()
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(AppBg)
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        if (booting) {
            BootSplash()
        } else {
            val current = screen
            val showMainNav = current is AppScreen.Home ||
                current is AppScreen.Vod ||
                current is AppScreen.Moments ||
                current is AppScreen.Rank ||
                current is AppScreen.Me
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f)) {
                    when (current) {
                        AppScreen.Login -> LoginScreen(vm)
                        AppScreen.Register -> RegisterScreen(vm)
                        AppScreen.Home -> HomeScreen(vm)
                        AppScreen.Me -> MeScreen(vm)
                        AppScreen.Recharge -> RechargeScreen(vm)
                        AppScreen.Withdraw -> WithdrawScreen(vm)
                        AppScreen.Earnings -> EarningsScreen(vm)
                        AppScreen.Rank -> RankScreen(vm)
                        AppScreen.Moments -> MomentsScreen(vm)
                        AppScreen.Vod -> VodScreen(vm, onGoMe = { vm.openMe() })
                        is AppScreen.Profile -> ProfileScreen(vm)
                        is AppScreen.Broadcast -> BroadcastScreen(vm, current.roomId)
                        is AppScreen.Watch -> WatchScreen(vm, current.roomId)
                    }
                }
                if (showMainNav) {
                    AppBottomNav(vm, current, features)
                }
            }
        }
        message?.let { text ->
            Surface(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                shape = RoundedCornerShape(10.dp),
                color = Color(0xFF3B1F25),
            ) {
                Text(
                    text = text,
                    color = Color(0xFFFFC9CC),
                    fontSize = 13.sp,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                )
            }
        }
        if (showCustomerService) {
            CustomerServiceBall(
                vm = vm,
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(end = 16.dp, bottom = 84.dp),
            )
        }
        updateUi?.let { ui ->
            UpdateDialog(
                ui = ui,
                onLater = { vm.dismissUpdate() },
                onDownload = { vm.downloadUpdate() },
                onInstall = { vm.installUpdate() },
            )
        }
    }
}

@Composable
private fun BootSplash() {
    Column(
        modifier = Modifier.fillMaxSize(),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Spacer(Modifier.size(220.dp))
        Text(
            text = "🍉 大西瓜直播",
            color = BrandRed,
            fontSize = 28.sp,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = "正在加载…",
            color = AppMuted,
            fontSize = 13.sp,
            modifier = Modifier.padding(top = 8.dp),
        )
        CircularProgressIndicator(
            modifier = Modifier.padding(top = 24.dp).size(26.dp),
            color = BrandRed,
            strokeWidth = 2.dp,
        )
    }
}

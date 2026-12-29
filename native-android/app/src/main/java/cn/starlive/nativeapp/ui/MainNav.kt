package cn.starlive.nativeapp.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.AppScreen
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.data.SystemFeatures

/**
 * 主导航固定在最下方，符合单手操作习惯；后台关闭的入口（影视/瓜圈）直接不显示。
 * 二级页面（充值、观看、开播等）仍使用页面顶部返回，不显示这条主导航。
 */
@Composable
fun AppBottomNav(vm: AppViewModel, current: AppScreen, features: SystemFeatures) {
    Surface(color = AppSurface) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.SpaceEvenly,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            NavItem("🏠", "首页", current is AppScreen.Home, Modifier.weight(1f)) { vm.goHome() }
            if (features.vodEnabled) {
                NavItem("🎬", "影视", current is AppScreen.Vod, Modifier.weight(1f)) { vm.openVod() }
            }
            if (features.momentsEnabled) {
                NavItem("🌱", "瓜圈", current is AppScreen.Moments, Modifier.weight(1f)) { vm.openMoments() }
            }
            NavItem("🏆", "排行", current is AppScreen.Rank, Modifier.weight(1f)) { vm.openRank() }
            NavItem("👤", "我的", current is AppScreen.Me, Modifier.weight(1f)) { vm.openMe() }
        }
    }
}

@Composable
private fun NavItem(
    icon: String,
    label: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val color = if (selected) BrandRed else AppMuted
    Column(
        modifier = modifier
            .clickable(onClick = onClick)
            .padding(vertical = 3.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(icon, fontSize = 19.sp)
        Text(
            label,
            color = color,
            fontSize = 11.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
        )
    }
}

package cn.starlive.nativeapp

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.core.view.WindowCompat
import cn.starlive.nativeapp.ui.AppRoot
import cn.starlive.nativeapp.ui.AppBg
import cn.starlive.nativeapp.ui.StarLiveTheme

class MainActivity : ComponentActivity() {
    private val viewModel: AppViewModel by viewModels()

    override fun onResume() {
        super.onResume()
        // 从后台回来时检查一次（10 分钟节流）；启动后的首次检查由登录态恢复/登录流程触发。
        viewModel.checkForUpdate(silent = true)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        setContent {
            StarLiveTheme {
                Surface(modifier = Modifier.fillMaxSize(), color = AppBg) {
                    AppRoot(viewModel)
                }
            }
        }
    }
}

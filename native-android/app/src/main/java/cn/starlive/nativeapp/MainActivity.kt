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

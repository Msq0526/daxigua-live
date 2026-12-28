package cn.starlive.nativeapp.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

val AppBg = Color(0xFF0B0F17)
val AppSurface = Color(0xFF111827)
val AppSurface2 = Color(0xFF172033)
val AppText = Color(0xFFE5E7EB)
val AppMuted = Color(0xFF94A3B8)
val BrandRed = Color(0xFFFF5A5F)
val BrandBlue = Color(0xFF60A5FA)
val AppGreen = Color(0xFF34D399)

@Composable
fun StarLiveTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = BrandRed,
            onPrimary = Color.White,
            secondary = BrandBlue,
            onSecondary = Color(0xFF0B1220),
            background = AppBg,
            onBackground = AppText,
            surface = AppSurface,
            onSurface = AppText,
            surfaceVariant = AppSurface2,
            onSurfaceVariant = AppMuted,
            error = Color(0xFFFF6B6B),
        ),
        content = content,
    )
}

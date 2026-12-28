package cn.starlive.nativeapp.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.beauty.BeautyState
import kotlin.math.roundToInt

@Composable
fun BeautyPanel(state: BeautyState, onChange: (BeautyState) -> Unit, onClose: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
            .padding(bottom = 28.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text("美颜", color = AppText, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Text("人脸美颜 · 妆效 · 滤镜（其余功能已关闭）", color = AppMuted, fontSize = 11.sp)
            }
            Switch(
                checked = state.enabled,
                onCheckedChange = { onChange(state.copy(enabled = it)) },
            )
            androidx.compose.material3.TextButton(onClick = onClose) {
                Text("收起", color = BrandBlue)
            }
        }

        SectionTitle("一键风格")
        Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            StateChip("自然", state, BeautyState.NATURAL, onChange)
            StateChip("白净", state, BeautyState.BRIGHT, onChange)
            StateChip("粉嫩", state, BeautyState.PINK, onChange)
            StateChip("男士", state, BeautyState.MENS, onChange)
        }

        SectionTitle("肤质")
        PercentSlider("磨皮", state.smoothing) { onChange(state.copy(smoothing = it)) }
        PercentSlider("美白", state.whiten) { onChange(state.copy(whiten = it)) }
        PercentSlider("红润", state.rosy) { onChange(state.copy(rosy = it)) }
        PercentSlider("清晰", state.sharpness) { onChange(state.copy(sharpness = it)) }

        SectionTitle("脸型")
        PercentSlider("瘦脸", state.faceSlim) { onChange(state.copy(faceSlim = it)) }
        PercentSlider("大眼", state.eyeEnlarge) { onChange(state.copy(eyeEnlarge = it)) }
        PercentSlider("瘦鼻", state.noseSlim) { onChange(state.copy(noseSlim = it)) }
        PercentSlider("V 脸", state.vFace) { onChange(state.copy(vFace = it)) }

        SectionTitle("妆效")
        PercentSlider("口红", state.lipstick) { onChange(state.copy(lipstick = it)) }
        Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            BeautyState.LIPS.forEach { (id, label) ->
                Chip(
                    label = label,
                    selected = state.lipstickColor == id,
                    onClick = { onChange(state.copy(lipstickColor = id)) },
                )
            }
        }
        Row(
            modifier = Modifier.padding(top = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Chip("丝绒", state.lipstickFinish == "velvet") { onChange(state.copy(lipstickFinish = "velvet")) }
            Chip("水光", state.lipstickFinish == "glossy") { onChange(state.copy(lipstickFinish = "glossy")) }
        }
        PercentSlider("腮红", state.blush) { onChange(state.copy(blush = it)) }
        PercentSlider("眼影", state.eyeshadow) { onChange(state.copy(eyeshadow = it)) }
        PercentSlider("眼线", state.eyeliner) { onChange(state.copy(eyeliner = it)) }
        PercentSlider("眉毛", state.eyebrow) { onChange(state.copy(eyebrow = it)) }
        PercentSlider("卧蚕", state.aegyoSal) { onChange(state.copy(aegyoSal = it)) }

        SectionTitle("滤镜")
        Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            BeautyState.LUTS.forEach { (id, label) ->
                Chip(
                    label = label,
                    selected = state.lutId == id,
                    onClick = { onChange(state.copy(lutId = id)) },
                )
            }
        }
        PercentSlider("滤镜强度", state.lutIntensity) { onChange(state.copy(lutIntensity = it)) }

        SectionTitle("画面")
        Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text("左右镜像", color = AppText, fontSize = 13.sp)
                Text("同时作用于预览和推流", color = AppMuted, fontSize = 11.sp)
            }
            Switch(
                checked = state.mirror,
                onCheckedChange = { onChange(state.copy(mirror = it)) },
            )
        }
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(
        text = text,
        color = AppMuted,
        fontSize = 11.sp,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.padding(top = 16.dp, bottom = 4.dp),
    )
}

@Composable
private fun PercentSlider(label: String, value: Float, onChange: (Float) -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = AppText, fontSize = 12.sp, modifier = Modifier.width(56.dp))
        Slider(
            value = value.coerceIn(0f, 1f),
            onValueChange = onChange,
            modifier = Modifier.weight(1f),
            colors = SliderDefaults.colors(
                thumbColor = BrandBlue,
                activeTrackColor = BrandBlue,
                inactiveTrackColor = Color(0xFF2A3446),
            ),
        )
        Text(
            text = "${(value * 100).roundToInt()}",
            color = AppMuted,
            fontSize = 11.sp,
            modifier = Modifier.width(34.dp),
        )
    }
}

@Composable
private fun StateChip(label: String, current: BeautyState, target: BeautyState, onChange: (BeautyState) -> Unit) {
    Chip(
        label = label,
        selected = current.smoothing == target.smoothing &&
            current.whiten == target.whiten &&
            current.lipstick == target.lipstick &&
            current.lutId == target.lutId,
        onClick = { onChange(target.copy(enabled = true, mirror = current.mirror)) },
    )
}

@Composable
private fun Chip(label: String, selected: Boolean, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(18.dp),
        color = if (selected) Color(0xFF1E3A8A) else AppSurface2,
        border = BorderStroke(1.dp, if (selected) BrandBlue else Color(0xFF2A3446)),
    ) {
        Text(
            text = label,
            color = if (selected) Color(0xFFBFDBFE) else AppText,
            fontSize = 12.sp,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
        )
    }
}

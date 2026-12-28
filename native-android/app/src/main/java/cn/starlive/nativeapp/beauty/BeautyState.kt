package cn.starlive.nativeapp.beauty

import cn.starlive.nativeapp.data.AppPrefs
import io.bebebus.livebeauty.LiveBeautyPresets
import io.bebebus.livebeauty.VideoEffectsConfig
import org.json.JSONObject

data class BeautyState(
    val enabled: Boolean = true,
    val smoothing: Float = 0.52f,
    val whiten: Float = 0.32f,
    val rosy: Float = 0.16f,
    val sharpness: Float = 0.20f,
    val faceSlim: Float = 0.35f,
    val eyeEnlarge: Float = 0.28f,
    val noseSlim: Float = 0.20f,
    val vFace: Float = 0.25f,
    val lipstick: Float = 0.40f,
    val lipstickColor: String = "rose_bean",
    val lipstickFinish: String = "glossy",
    val blush: Float = 0.25f,
    val blushColor: String = "peach",
    val eyeshadow: Float = 0.20f,
    val eyeshadowColor: String = "peach_pink",
    val eyeliner: Float = 0.15f,
    val eyebrow: Float = 0.15f,
    val aegyoSal: Float = 0.15f,
    val lutId: String = "natural_studio",
    val lutIntensity: Float = 0.40f,
    val mirror: Boolean = false,
) {
    fun toConfig(): VideoEffectsConfig {
        val base = LiveBeautyPresets.naturalStudio
        return base.copy(
            enabled = enabled,
            smoothing = smoothing.coerceIn(0f, 1f),
            brightness = 0.10f,
            filter = "none",
            skinOnly = true,
            sharpness = sharpness.coerceIn(0f, 1f),
            saturation = 1f,
            filterIntensity = 1f,
            compareOriginal = false,
            faceSlim = faceSlim.coerceIn(0f, 1f),
            eyeEnlarge = eyeEnlarge.coerceIn(0f, 1f),
            whiten = whiten.coerceIn(0f, 1f),
            rosy = rosy.coerceIn(0f, 1f),
            vFace = vFace.coerceIn(0f, 1f),
            noseSlim = noseSlim.coerceIn(0f, 1f),
            lipstick = lipstick.coerceIn(0f, 1f),
            lipstickColor = lipstickColor,
            lipstickFinish = lipstickFinish,
            blush = blush.coerceIn(0f, 1f),
            blushStyle = "apple",
            blushColor = blushColor,
            eyebrow = eyebrow.coerceIn(0f, 1f),
            eyebrowStyle = "natural",
            eyebrowColor = "dark_brown",
            eyeshadow = eyeshadow.coerceIn(0f, 1f),
            eyeshadowColor = eyeshadowColor,
            eyeliner = eyeliner.coerceIn(0f, 1f),
            aegyoSal = aegyoSal.coerceIn(0f, 1f),
            contour = 0f,
            highlight = 0f,
            contactLens = 0f,
            catchlight = 0f,
            lutUrl = if (lutId == "none") "" else "asset://luts/$lutId.png",
            lutIntensity = lutIntensity.coerceIn(0f, 1f),
            skinTexture = 0.45f,
            radiance = 0.25f,
            darkCircles = 0.35f,
            brightEyes = 0.30f,
            teethWhiten = 0.25f,
            nasolabial = 0f,
            // 明确关闭所有非人脸功能。
            waistSlim = 0f,
            bustEnhance = 0f,
            legLengthen = 0f,
            shoulderSlim = 0f,
            neckLengthen = 0f,
            backgroundBlur = 0f,
            virtualBgPreset = "none",
            virtualBgImagePath = "",
            virtualBgVideoPath = "",
            chromaKeyEnabled = false,
            gestureEffects = false,
            arAccessory = "none",
            arExpressionTrigger = false,
            hairDye = 0f,
            hairShine = 0f,
            maxFaces = 1,
            performanceTier = "auto",
        )
    }

    fun toJson(): String = JSONObject()
        .put("enabled", enabled)
        .put("smoothing", smoothing.toDouble())
        .put("whiten", whiten.toDouble())
        .put("rosy", rosy.toDouble())
        .put("sharpness", sharpness.toDouble())
        .put("faceSlim", faceSlim.toDouble())
        .put("eyeEnlarge", eyeEnlarge.toDouble())
        .put("noseSlim", noseSlim.toDouble())
        .put("vFace", vFace.toDouble())
        .put("lipstick", lipstick.toDouble())
        .put("lipstickColor", lipstickColor)
        .put("lipstickFinish", lipstickFinish)
        .put("blush", blush.toDouble())
        .put("blushColor", blushColor)
        .put("eyeshadow", eyeshadow.toDouble())
        .put("eyeshadowColor", eyeshadowColor)
        .put("eyeliner", eyeliner.toDouble())
        .put("eyebrow", eyebrow.toDouble())
        .put("aegyoSal", aegyoSal.toDouble())
        .put("lutId", lutId)
        .put("lutIntensity", lutIntensity.toDouble())
        .put("mirror", mirror)
        .toString()

    companion object {
        val LIPS = listOf(
            "rose_bean" to "玫瑰豆沙",
            "coral_peach" to "珊瑚蜜桃",
            "cherry_red" to "樱桃红",
            "milk_tea" to "奶茶",
            "berry_plum" to "莓果梅子",
            "orange_soda" to "橘子汽水",
        )
        val LUTS = listOf(
            "none" to "原图",
            "natural_studio" to "自然影棚",
            "clear_white" to "清透冷白",
            "peach_milk" to "蜜桃奶霜",
            "pure_pink" to "纯粉",
            "korean_glow" to "韩系水光",
            "japanese_airy" to "日系空气",
            "soft_film" to "柔焦胶片",
            "night_vibe" to "夜色氛围",
            "champagne_glam" to "香槟红毯",
            "sweet_berry" to "甜莓",
        )

        val NATURAL = BeautyState(
            smoothing = 0.45f, whiten = 0.28f, rosy = 0.15f, sharpness = 0.18f,
            faceSlim = 0.30f, eyeEnlarge = 0.24f, noseSlim = 0.15f, vFace = 0.18f,
            lipstick = 0.28f, lipstickColor = "rose_bean", lipstickFinish = "velvet",
            blush = 0.18f, blushColor = "peach", eyeshadow = 0.10f, eyeshadowColor = "earth",
            eyeliner = 0.08f, eyebrow = 0.12f, aegyoSal = 0.08f,
            lutId = "natural_studio", lutIntensity = 0.35f,
        )

        val BRIGHT = BeautyState(
            smoothing = 0.62f, whiten = 0.58f, rosy = 0.22f, sharpness = 0.25f,
            faceSlim = 0.46f, eyeEnlarge = 0.36f, noseSlim = 0.24f, vFace = 0.32f,
            lipstick = 0.42f, lipstickColor = "rose_bean", lipstickFinish = "glossy",
            blush = 0.28f, blushColor = "apricot", eyeshadow = 0.18f, eyeshadowColor = "peach_pink",
            eyeliner = 0.12f, eyebrow = 0.16f, aegyoSal = 0.16f,
            lutId = "clear_white", lutIntensity = 0.52f,
        )

        val PINK = BeautyState(
            smoothing = 0.58f, whiten = 0.42f, rosy = 0.34f, sharpness = 0.20f,
            faceSlim = 0.38f, eyeEnlarge = 0.32f, noseSlim = 0.20f, vFace = 0.25f,
            lipstick = 0.46f, lipstickColor = "coral_peach", lipstickFinish = "glossy",
            blush = 0.36f, blushColor = "rose", eyeshadow = 0.30f, eyeshadowColor = "peach_pink",
            eyeliner = 0.18f, eyebrow = 0.18f, aegyoSal = 0.22f,
            lutId = "sweet_berry", lutIntensity = 0.42f,
        )

        val MENS = BeautyState(
            smoothing = 0.38f, whiten = 0.18f, rosy = 0.05f, sharpness = 0.25f,
            faceSlim = 0.20f, eyeEnlarge = 0.12f, noseSlim = 0.15f, vFace = 0.10f,
            lipstick = 0f, blush = 0f, eyeshadow = 0f, eyeliner = 0f, eyebrow = 0.18f,
            aegyoSal = 0f, lutId = "natural_studio", lutIntensity = 0.30f,
        )

        fun load(prefs: AppPrefs): BeautyState {
            val raw = prefs.beautyJson ?: return BeautyState()
            return runCatching {
                val o = JSONObject(raw)
                BeautyState(
                    enabled = o.optBoolean("enabled", true),
                    smoothing = o.optDouble("smoothing", 0.52).toFloat(),
                    whiten = o.optDouble("whiten", 0.32).toFloat(),
                    rosy = o.optDouble("rosy", 0.16).toFloat(),
                    sharpness = o.optDouble("sharpness", 0.20).toFloat(),
                    faceSlim = o.optDouble("faceSlim", 0.35).toFloat(),
                    eyeEnlarge = o.optDouble("eyeEnlarge", 0.28).toFloat(),
                    noseSlim = o.optDouble("noseSlim", 0.20).toFloat(),
                    vFace = o.optDouble("vFace", 0.25).toFloat(),
                    lipstick = o.optDouble("lipstick", 0.40).toFloat(),
                    lipstickColor = o.optString("lipstickColor", "rose_bean"),
                    lipstickFinish = o.optString("lipstickFinish", "glossy"),
                    blush = o.optDouble("blush", 0.25).toFloat(),
                    blushColor = o.optString("blushColor", "peach"),
                    eyeshadow = o.optDouble("eyeshadow", 0.20).toFloat(),
                    eyeshadowColor = o.optString("eyeshadowColor", "peach_pink"),
                    eyeliner = o.optDouble("eyeliner", 0.15).toFloat(),
                    eyebrow = o.optDouble("eyebrow", 0.15).toFloat(),
                    aegyoSal = o.optDouble("aegyoSal", 0.15).toFloat(),
                    lutId = o.optString("lutId", "natural_studio"),
                    lutIntensity = o.optDouble("lutIntensity", 0.40).toFloat(),
                    mirror = o.optBoolean("mirror", false),
                )
            }.getOrElse { BeautyState() }
        }
    }
}

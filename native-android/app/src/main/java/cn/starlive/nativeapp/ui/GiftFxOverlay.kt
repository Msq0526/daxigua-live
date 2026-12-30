package cn.starlive.nativeapp.ui

import android.graphics.BitmapFactory
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationVector1D
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.data.Gift
import cn.starlive.nativeapp.data.GiftEvent
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin

/**
 * 礼物全屏特效（从旧版 RN GiftFxOverlay 迁移，档位阈值保持一致）：
 *   float <10 / drive >=10 / fireworks >=88 / rocket >=188 / carteam >=388 / epic >=888
 * 越贵档位越高、动画时间越长、屏幕元素越丰富。
 */

enum class GiftFxTier { Float, Drive, Fireworks, Rocket, Carteam, Epic }

enum class GiftFxSlot { Small, Current, Queue }

data class GiftFxItem(
    val uid: Long,
    val key: String,
    val fromName: String,
    val giftId: String,
    val giftName: String,
    val icon: String,
    val count: Int,
    val total: Int,
    val tier: GiftFxTier,
    val combo: Int,
    val at: Long,
    val startedAt: Long,
    val slot: GiftFxSlot,
)

private fun giftFxTierOf(total: Int): GiftFxTier = when {
    total >= 888 -> GiftFxTier.Epic
    total >= 388 -> GiftFxTier.Carteam
    total >= 188 -> GiftFxTier.Rocket
    total >= 88 -> GiftFxTier.Fireworks
    total >= 10 -> GiftFxTier.Drive
    else -> GiftFxTier.Float
}

private fun giftFxDuration(tier: GiftFxTier): Int = when (tier) {
    GiftFxTier.Float -> 2000
    GiftFxTier.Drive -> 2400
    GiftFxTier.Fireworks -> 3600
    GiftFxTier.Rocket -> 4400
    GiftFxTier.Carteam -> 4200
    GiftFxTier.Epic -> 5600
}

private fun giftFxRank(tier: GiftFxTier): Int = tier.ordinal
private fun giftFxIsBig(tier: GiftFxTier): Boolean = giftFxRank(tier) >= GiftFxTier.Fireworks.ordinal

private const val FX_MAX_SMALL = 4
private const val FX_MAX_QUEUE = 3
private const val FX_MERGE_MS = 2000L
private const val FX_HIDE_MS = 2200L

/**
 * 队列 / 合并状态。小档（float / drive）最多 4 条并行；大档依次排队播放。
 * 同一发送者 2 秒内连送同款礼物会合并累加数量；档位升级时重新播放升级后的特效。
 */
class GiftFxState {
    var items by mutableStateOf<List<GiftFxItem>>(emptyList())
        private set
    var shakeX by mutableFloatStateOf(0f)
    var shakeY by mutableFloatStateOf(0f)
        private set
    private var seq = 0L

    fun push(gift: GiftEvent) {
        val count = gift.count.coerceAtLeast(1)
        val total = gift.price.coerceAtLeast(0) * count
        val tier = giftFxTierOf(total)
        val key = "${gift.fromUserId.ifBlank { gift.fromName.ifBlank { "观众" } }}|${gift.giftId}"
        val now = System.currentTimeMillis()

        val mergeIndex = items.indexOfFirst {
            it.key == key &&
                now - it.at < FX_MERGE_MS &&
                (it.slot == GiftFxSlot.Queue || now - it.startedAt < giftFxDuration(it.tier) * 0.75f)
        }
        if (mergeIndex >= 0) {
            val old = items[mergeIndex]
            val mergedTier = if (giftFxRank(tier) > giftFxRank(old.tier)) tier else old.tier
            val merged = old.copy(
                count = old.count + count,
                total = old.total + total,
                tier = mergedTier,
                combo = old.combo + 1,
                at = now,
            )
            if (old.slot == GiftFxSlot.Current && mergedTier != old.tier) {
                items = items.filterNot { it.uid == old.uid }
                admit(merged.copy(uid = ++seq, startedAt = now), now)
            } else if (old.slot == GiftFxSlot.Small && giftFxIsBig(mergedTier)) {
                items = items.filterNot { it.uid == old.uid }
                admit(merged.copy(uid = ++seq, startedAt = now), now)
            } else {
                items = items.map { if (it.uid == old.uid) merged else it }
            }
            return
        }

        val item = GiftFxItem(
            uid = ++seq,
            key = key,
            fromName = gift.fromName.ifBlank { "观众" },
            giftId = gift.giftId,
            giftName = gift.giftName,
            icon = gift.giftIcon,
            count = count,
            total = total,
            tier = tier,
            combo = 1,
            at = now,
            startedAt = now,
            slot = GiftFxSlot.Queue,
        )
        admit(item, now)
    }

    private fun admit(item: GiftFxItem, now: Long) {
        if (giftFxIsBig(item.tier)) {
            if (items.none { it.slot == GiftFxSlot.Current }) {
                items = items + item.copy(slot = GiftFxSlot.Current, startedAt = now)
            } else {
                val queue = items.filter { it.slot == GiftFxSlot.Queue }
                val drop = if (queue.size >= FX_MAX_QUEUE) queue.minByOrNull { it.at } else null
                val base = if (drop != null) items.filterNot { it.uid == drop.uid } else items
                items = base + item.copy(slot = GiftFxSlot.Queue)
            }
        } else {
            val small = items.filter { it.slot == GiftFxSlot.Small }
            val drop = if (small.size >= FX_MAX_SMALL) small.minByOrNull { it.startedAt } else null
            val base = if (drop != null) items.filterNot { it.uid == drop.uid } else items
            items = base + item.copy(slot = GiftFxSlot.Small, startedAt = now)
        }
    }

    fun done(uid: Long) {
        val removed = items.firstOrNull { it.uid == uid } ?: return
        var next = items.filterNot { it.uid == uid }
        if (removed.slot == GiftFxSlot.Current) {
            val head = next.filter { it.slot == GiftFxSlot.Queue }.minByOrNull { it.at }
            if (head != null) {
                val now = System.currentTimeMillis()
                next = next.map { if (it.uid == head.uid) it.copy(slot = GiftFxSlot.Current, startedAt = now) else it }
            }
        }
        items = next
    }

    fun setShake(x: Float, y: Float) {
        shakeX = x
        shakeY = y
    }

    fun clearShake() {
        shakeX = 0f
        shakeY = 0f
    }
}

@Composable
fun GiftFxOverlay(
    state: GiftFxState,
    serverUrl: String = "",
    bannerTopFraction: Float = 0.44f,
    modifier: Modifier = Modifier,
) {
    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .clearAndSetSemantics {},
    ) {
        val w = maxWidth
        val h = maxHeight
        val bannerTop = h * bannerTopFraction

        state.items.filter { it.slot == GiftFxSlot.Small }.forEach { fx ->
            key(fx.uid) {
                LaunchedEffect(fx.uid) {
                    delay(giftFxDuration(fx.tier).toLong() + 250L)
                    state.done(fx.uid)
                }
                TrailFx(
                    fx = fx,
                    w = w,
                    h = h,
                    serverUrl = serverUrl,
                    lane = (fx.uid % 4).toInt(),
                )
            }
        }

        val current = state.items.firstOrNull { it.slot == GiftFxSlot.Current }
        if (current != null) {
            key(current.uid) {
                LaunchedEffect(current.uid) {
                    delay(giftFxDuration(current.tier).toLong() + 200L)
                    state.done(current.uid)
                }
                when (current.tier) {
                    GiftFxTier.Fireworks -> ConvoyFx(current, serverUrl, w, h, bannerTop)
                    GiftFxTier.Rocket -> PyroFx(current, serverUrl, w, h, bannerTop)
                    GiftFxTier.Carteam -> RocketFx(current, serverUrl, w, h, bannerTop, state)
                    GiftFxTier.Epic -> EpicFx(current, serverUrl, w, h, bannerTop)
                    else -> Unit
                }
            }
        }
    }
}

/* ----------------------------- 小档拖尾 ----------------------------- */

private val TRAIL_LANES = listOf(0.3f, 0.68f, 0.47f, 0.84f)
private val TRAIL_TAIL = listOf(0.76f to 0.86f, 0.62f to 0.72f, 0.52f to 0.6f, 0.43f to 0.5f, 0.36f to 0.42f, 0.3f to 0.35f, 0.25f to 0.28f)

@Composable
private fun TrailFx(fx: GiftFxItem, w: Dp, h: Dp, serverUrl: String, lane: Int) {
    val big = fx.tier != GiftFxTier.Float
    val lead = if (big) 50 else 40
    val tailN = if (big) 7 else 4
    val travel = if (big) 1750 else 1550
    val p = remember(fx.uid) { Animatable(0f) }
    LaunchedEffect(fx.uid) { p.animateTo(1f, tween(travel, easing = LinearEasing)) }
    val bmp = rememberGiftBitmap(fx.icon, serverUrl)
    val emoji = giftIconEmoji(fx.giftId, fx.icon)
    val density = LocalDensity.current
    val wPx = with(density) { w.toPx() }
    val hPx = with(density) { h.toPx() }
    val leadPx = with(density) { lead.dp.toPx() }
    val gapPx = with(density) { (if (big) 20 else 16).dp.toPx() }
    val dir = if (lane % 2 == 0) 1 else -1
    val yPx = 56.dp.value * density.density + hPx * (TRAIL_LANES[lane % TRAIL_LANES.size] * 0.46f)
    val startPx = if (dir == 1) -leadPx else wPx + leadPx
    val totalPx = if (dir == 1) wPx + leadPx * 2 else -(wPx + leadPx * 2)

    Box(Modifier.fillMaxSize()) {
        if (big) {
            val glowDp = (lead * 2.8f).dp
            val glowPx = with(density) { glowDp.toPx() }
            Box(
                modifier = Modifier
                    .size(glowDp)
                    .graphicsLayer {
                        translationX = startPx + totalPx * p.value - glowPx / 2f
                        translationY = yPx - glowPx / 2f
                        alpha = 0.58f
                    }
                    .background(
                        Brush.radialGradient(listOf(Color(0xB3FFD60A), Color(0x00FFD60A)), radius = glowPx / 2f),
                        CircleShape,
                    ),
            )
            // 两道光带
            val streak1 = w * 0.42f
            val streak2 = w * 0.28f
            Box(
                modifier = Modifier
                    .width(streak1)
                    .height(4.dp)
                    .graphicsLayer {
                        translationX = startPx + totalPx * p.value - streak1.value * density.density * 0.5f
                        translationY = yPx - 2.dp.value * density.density
                        alpha = 0.72f
                    }
                    .background(
                        Brush.horizontalGradient(listOf(Color(0x00FFD60A), Color(0xCCFFD60A), Color(0x00FFD60A))),
                        RoundedCornerShape(2.dp),
                    ),
            )
            Box(
                modifier = Modifier
                    .width(streak2)
                    .height(3.dp)
                    .graphicsLayer {
                        translationX = startPx + totalPx * p.value - streak2.value * density.density * 0.5f
                        translationY = yPx + 8.dp.value * density.density
                        alpha = 0.38f
                    }
                    .background(
                        Brush.horizontalGradient(listOf(Color(0x00FFFFFF), Color(0x99FFFFFF), Color(0x00FFFFFF))),
                        RoundedCornerShape(2.dp),
                    ),
            )
        }

        for (i in tailN downTo 1) {
            val (scale, opacity) = TRAIL_TAIL[i - 1]
            val glyphDp = (lead * scale).dp
            val glyphPx = with(density) { glyphDp.toPx() }
            FxGlyph(
                bmp = bmp,
                emoji = emoji,
                size = glyphDp,
                modifier = Modifier.graphicsLayer {
                    translationX = startPx + totalPx * p.value - dir * i * gapPx - glyphPx / 2f
                    translationY = yPx - glyphPx / 2f
                    alpha = opacity
                },
            )
        }

        val leadDp = lead.dp
        val leadPxHalf = with(density) { leadDp.toPx() } / 2f
        FxGlyph(
            bmp = bmp,
            emoji = emoji,
            size = leadDp,
            modifier = Modifier.graphicsLayer {
                translationX = startPx + totalPx * p.value - leadPxHalf
                translationY = yPx - leadPxHalf
            },
        )
    }
}

/* ----------------------------- 中档：三队礼物横穿 + 横幅 ----------------------------- */

@Composable
private fun ConvoyFx(fx: GiftFxItem, serverUrl: String, w: Dp, h: Dp, bannerTop: Dp) {
    val t = rememberShowProgress(fx.uid, giftFxDuration(fx.tier))
    val bmp = rememberGiftBitmap(fx.icon, serverUrl)
    val emoji = giftIconEmoji(fx.giftId, fx.icon)
    val density = LocalDensity.current
    val wPx = with(density) { w.toPx() }
    val hPx = with(density) { h.toPx() }
    val sizes = listOf(44, 36, 30, 26, 22)
    val trainWidthDp = 64.dp + sizes.sum().dp + (sizes.size * 2).dp
    val trainWidthPx = with(density) { trainWidthDp.toPx() }
    val durationMs = giftFxDuration(fx.tier).toFloat()

    Box(Modifier.fillMaxSize()) {
        (0..2).forEach { lane ->
            val dir = if (lane % 2 == 0) 1 else -1
            val laneY = hPx * (0.16f + 0.14f * lane)
            Row(
                modifier = Modifier.graphicsLayer {
                    val ms = t.value * durationMs - lane * 160f
                    val lp = (ms / 2200f).coerceIn(0f, 1f)
                    val start = if (dir == 1) -trainWidthPx else wPx + trainWidthPx
                    val shift = (wPx + trainWidthPx * 2f) * lp
                    translationX = start + if (dir == 1) shift else -shift
                    translationY = laneY + sin(t.value * durationMs / 1000f * 16f + lane) * 5f * density.density
                    alpha = if (lp <= 0f || lp >= 1f) 0f else 1f
                },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .width(64.dp)
                        .height(5.dp)
                        .background(
                            Brush.horizontalGradient(listOf(Color(0x00FFFFFF), Color(0xCCFFFFFF), Color(0x00FFFFFF))),
                            CircleShape,
                        ),
                )
                sizes.forEach { s -> FxGlyph(bmp, emoji, s.dp) }
            }
        }
        BannerFx(
            fx = fx,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = bannerTop),
            tone = BannerTone.Blue,
            big = false,
            giant = false,
            t = t,
            serverUrl = serverUrl,
        )
    }
}

/* ----------------------------- 大档：全屏烟花 ----------------------------- */

@Composable
private fun PyroFx(fx: GiftFxItem, serverUrl: String, w: Dp, h: Dp, bannerTop: Dp) {
    val t = rememberShowProgress(fx.uid, giftFxDuration(fx.tier))
    val density = LocalDensity.current
    val wPx = with(density) { w.toPx() }
    val hPx = with(density) { h.toPx() }
    Box(Modifier.fillMaxSize()) {
        FireworksCanvas(
            uid = fx.uid,
            widthPx = wPx,
            heightPx = hPx,
            durationMs = giftFxDuration(fx.tier),
            rounds = 5,
            count = 20,
            hue = 1,
            yMinFrac = 0.24f,
            yMaxFrac = 0.78f,
            radiusFrac = 0.30f,
            gapMs = 640,
        )
        BannerFx(
            fx = fx,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = bannerTop),
            tone = BannerTone.Violet,
            big = false,
            giant = false,
            t = t,
            serverUrl = serverUrl,
        )
    }
}

/* ----------------------------- 特大档：火箭升空 + 震动 ----------------------------- */

@Composable
private fun RocketFx(
    fx: GiftFxItem,
    serverUrl: String,
    w: Dp,
    h: Dp,
    bannerTop: Dp,
    state: GiftFxState,
) {
    val t = rememberShowProgress(fx.uid, giftFxDuration(fx.tier))
    val rise = remember(fx.uid) { Animatable(0f) }
    LaunchedEffect(fx.uid) {
        delay(380)
        rise.animateTo(1f, tween(2400, easing = CubicBezierEasing(0.55f, 0f, 1f, 0.45f)))
    }
    // 屏幕震动：点火后正向抖一轮、反向抖一轮，两头都归零
    LaunchedEffect(fx.uid) {
        delay(300)
        val start = withFrameNanos { it }
        while (true) {
            val now = withFrameNanos { it }
            val ms = (now - start) / 1_000_000f
            if (ms > 1120f) break
            val p = if (ms < 560f) ms / 560f else 1f - (ms - 560f) / 560f
            val amp = 18f * p
            state.setShake(sin(ms / 18f) * amp, cos(ms / 14f) * amp * 0.7f)
        }
        state.clearShake()
    }
    DisposableEffect(fx.uid) { onDispose { state.clearShake() } }

    val bmp = rememberGiftBitmap(fx.icon, serverUrl)
    val emoji = giftIconEmoji(fx.giftId, fx.icon)
    val density = LocalDensity.current
    val wPx = with(density) { w.toPx() }
    val hPx = with(density) { h.toPx() }
    val padTopPx = hPx * 0.58f
    val endPx = -hPx * 0.55f
    val durationMs = giftFxDuration(fx.tier).toFloat()

    Box(Modifier.fillMaxSize()) {
        // 点火整屏闪金光
        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    val v = t.value
                    alpha = when {
                        v < 0.06f -> v / 0.06f * 0.9f
                        v < 0.16f -> (1f - (v - 0.06f) / 0.10f) * 0.9f
                        else -> 0f
                    }
                }
                .background(Color(0xFFFFD60A)),
        )
        SpeedLinesCanvas(
            uid = fx.uid,
            widthPx = wPx,
            heightPx = hPx,
            durationMs = durationMs.toInt(),
        )
        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    translationY = padTopPx + (endPx - padTopPx) * rise.value
                },
            contentAlignment = Alignment.TopCenter,
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier.graphicsLayer {
                    val v = t.value
                    val s = 0.3f + 0.7f * min(1f, v / 0.12f)
                    scaleX = s
                    scaleY = s
                },
            ) {
                FxGlyph(bmp, emoji, 54.dp)
                Text("🚀", fontSize = 84.sp, lineHeight = 92.sp)
                Text(
                    "🔥",
                    fontSize = 44.sp,
                    lineHeight = 50.sp,
                    modifier = Modifier.graphicsLayer {
                        val v = t.value * durationMs
                        val flick = 1f + 0.7f * (sin(v / 35f) * 0.5f + 0.5f)
                        scaleY = flick
                        alpha = 0.65f + 0.35f * (sin(v / 24f) * 0.5f + 0.5f)
                    },
                )
            }
        }
        BannerFx(
            fx = fx,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = bannerTop),
            tone = BannerTone.Gold,
            big = true,
            giant = false,
            t = t,
            serverUrl = serverUrl,
        )
    }
}

@Composable
private fun SpeedLinesCanvas(uid: Long, widthPx: Float, heightPx: Float, durationMs: Int) {
    val elapsed = remember(uid) { mutableLongStateOf(0L) }
    LaunchedEffect(uid) {
        val start = withFrameNanos { it }
        while (true) {
            withFrameNanos { now -> elapsed.longValue = (now - start) / 1_000_000L }
        }
    }
    Canvas(Modifier.fillMaxSize()) {
        val t = elapsed.longValue
        if (t < 380L) return@Canvas
        for (i in 0 until 8) {
            val delayMs = 380L + i * 110L
            if (t < delayMs) continue
            val cycle = 520 + (i % 4) * 40
            val p = (((t - delayMs) % cycle) / cycle.toFloat()).coerceIn(0f, 1f)
            val x = widthPx * (0.5f + (fxSeed(uid, i) - 0.5f) * 0.36f)
            val y = heightPx * (0.78f - 0.86f * p)
            val alpha = (sin(p * PI).toFloat().coerceIn(0f, 1f)) * 0.7f
            drawLine(
                color = Color.White.copy(alpha = alpha),
                start = Offset(x, y),
                end = Offset(x, y - heightPx * 0.12f),
                strokeWidth = 3f,
                cap = StrokeCap.Round,
            )
        }
    }
}

/* ----------------------------- 顶格：盛典 ----------------------------- */

@Composable
private fun EpicFx(fx: GiftFxItem, serverUrl: String, w: Dp, h: Dp, bannerTop: Dp) {
    val t = rememberShowProgress(fx.uid, giftFxDuration(fx.tier))
    val density = LocalDensity.current
    val wPx = with(density) { w.toPx() }
    val hPx = with(density) { h.toPx() }
    val durationMs = giftFxDuration(fx.tier).toFloat()
    val coins = remember(fx.uid, wPx) {
        List(18) { i ->
            CoinSpec(
                emoji = listOf("💰", "✨", "💎", "💰", "⭐")[i % 5],
                x = 0.02f + 0.94f * fxSeed(fx.uid + 7, i),
                delayMs = (fxSeed(fx.uid + 7, i + 30) * 1900f).toLong(),
                durationMs = (2300f + fxSeed(fx.uid + 7, i + 60) * 1300f).toInt(),
                sizeSp = 22f + fxSeed(fx.uid + 7, i + 90) * 20f,
                tilt = fxSeed(fx.uid + 7, i + 120) * 60f - 30f,
            )
        }
    }

    Box(Modifier.fillMaxSize()) {
        // 底部金光：一个只露出顶上一截的金色大圆
        Box(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .padding(top = h - w * 0.5f)
                .size(w * 1.8f)
                .graphicsLayer {
                    val v = t.value
                    alpha = when {
                        v < 0.08f -> v / 0.08f
                        v > 0.9f -> ((1f - v) / 0.1f).coerceAtLeast(0f)
                        else -> 1f
                    }
                }
                .background(
                    Brush.radialGradient(
                        listOf(Color(0xCCFFB800), Color(0x33FFB800), Color(0x00FFB800)),
                    ),
                    CircleShape,
                ),
        )
        FireworksCanvas(
            uid = fx.uid,
            widthPx = wPx,
            heightPx = hPx,
            durationMs = giftFxDuration(fx.tier),
            rounds = 7,
            count = 24,
            hue = 3,
            yMinFrac = 0.22f,
            yMaxFrac = 0.78f,
            radiusFrac = 0.34f,
            gapMs = 560,
        )
        coins.forEach { coin ->
            CoinRain(coin = coin, w = w, hPx = hPx, density = density)
        }
        BannerFx(
            fx = fx,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = bannerTop),
            tone = BannerTone.Gold,
            big = true,
            giant = true,
            t = t,
            serverUrl = serverUrl,
        )
    }
}

private data class CoinSpec(
    val emoji: String,
    val x: Float,
    val delayMs: Long,
    val durationMs: Int,
    val sizeSp: Float,
    val tilt: Float,
)

@Composable
private fun CoinRain(coin: CoinSpec, w: Dp, hPx: Float, density: androidx.compose.ui.unit.Density) {
    val p = remember(coin.x, coin.delayMs) { Animatable(0f) }
    LaunchedEffect(coin.x, coin.delayMs) {
        delay(coin.delayMs)
        p.animateTo(1f, tween(coin.durationMs, easing = LinearEasing))
    }
    val startPx = with(density) { (-60).dp.toPx() }
    val endPx = hPx + with(density) { 60.dp.toPx() }
    Text(
        text = coin.emoji,
        fontSize = coin.sizeSp.sp,
        modifier = Modifier
            .padding(start = w * coin.x)
            .graphicsLayer {
                val v = p.value
                translationY = startPx + (endPx - startPx) * v
                alpha = when {
                    v < 0.08f -> v / 0.08f
                    v > 0.86f -> ((1f - v) / 0.14f).coerceAtLeast(0f)
                    else -> 1f
                }
                rotationZ = coin.tilt
            },
    )
}

/* ----------------------------- 横幅 ----------------------------- */

private enum class BannerTone { Blue, Violet, Gold }

private data class BannerColors(
    val bgStart: Color,
    val bgEnd: Color,
    val border: Color,
    val halo: Color,
    val name: Color,
    val count: Color,
)

private fun bannerColors(tone: BannerTone): BannerColors = when (tone) {
    BannerTone.Blue -> BannerColors(
        bgStart = Color(0xE60E2048),
        bgEnd = Color(0xE61E2A6B),
        border = Color(0x8CA0C8FF),
        halo = Color(0x660A84FF),
        name = Color(0xFFCFE6FF),
        count = Color(0xFFFFD60A),
    )
    BannerTone.Violet -> BannerColors(
        bgStart = Color(0xE62C124A),
        bgEnd = Color(0xE64C1D82),
        border = Color(0x99D6BBFF),
        halo = Color(0x66A855F7),
        name = Color(0xFFEADCFF),
        count = Color(0xFFFFE066),
    )
    BannerTone.Gold -> BannerColors(
        bgStart = Color(0xE6382402),
        bgEnd = Color(0xE65A3A00),
        border = Color(0xFFFFD60A),
        halo = Color(0x73FFB800),
        name = Color(0xFFFFE9A8),
        count = Color(0xFFFFF3B0),
    )
}

@Composable
private fun BannerFx(
    fx: GiftFxItem,
    modifier: Modifier,
    tone: BannerTone,
    big: Boolean,
    giant: Boolean,
    t: Animatable<Float, AnimationVector1D>,
    serverUrl: String,
) {
    val c = bannerColors(tone)
    val shape = RoundedCornerShape(if (giant) 28.dp else 24.dp)
    val durationMs = giftFxDuration(fx.tier).toFloat()
    Box(modifier = modifier) {
        Box(
            modifier = Modifier
                .then(if (giant) Modifier.fillMaxWidth(0.92f) else Modifier.widthIn(max = 360.dp))
                .graphicsLayer {
                    val v = t.value
                    alpha = when {
                        v < 0.06f -> v / 0.06f
                        v > 0.92f -> ((1f - v) / 0.08f).coerceAtLeast(0f)
                        else -> 1f
                    }
                    val s = if (v < 0.07f) 0.55f + 0.45f * (v / 0.07f) else 1f
                    scaleX = s
                    scaleY = s
                    translationY = if (v > 0.92f) -14f * ((v - 0.92f) / 0.08f) else 0f
                }
                .shadow(if (giant) 22.dp else 16.dp, shape)
                .clip(shape)
                .background(Brush.horizontalGradient(listOf(c.bgStart, c.bgEnd)))
                .border(2.dp, c.border, shape)
                .padding(horizontal = if (giant) 18.dp else 14.dp, vertical = if (giant) 12.dp else 9.dp),
            contentAlignment = Alignment.CenterStart,
        ) {
            // 光晕呼吸层：在横幅内部叠一层更亮的渐变，透明度随时间呼吸
            Box(
                modifier = Modifier
                    .matchParentSize()
                    .graphicsLayer {
                        alpha = 0.16f + 0.14f * (sin(t.value * durationMs / 1300f * 2f * PI.toFloat()) * 0.5f + 0.5f)
                    }
                    .background(c.halo, shape),
            )
            if (giant) {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(
                        "— 全 场 盛 典 —",
                        color = Color(0xFFFFE9A8),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 4.sp,
                    )
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        GiftGlyphView(
                            gift = Gift(id = fx.giftId, name = fx.giftName, price = fx.total, icon = fx.icon),
                            size = 50,
                            serverUrl = serverUrl,
                        )
                        Spacer(Modifier.width(8.dp))
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(fx.fromName, color = c.name, fontSize = 20.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(" 送出 ", color = Color(0xFFD9C38A), fontSize = 16.sp, maxLines = 1)
                            Text(fx.giftName, color = Color.White, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("×${fx.count}", color = c.count, fontSize = 46.sp, fontWeight = FontWeight.Black)
                        Spacer(Modifier.width(12.dp))
                        if (fx.combo > 1) {
                            ComboBadge(fx.combo, giant = true)
                        } else {
                            Text("价值 ${fx.total} 币", color = Color(0xFFFFE9A8), fontSize = 14.sp, fontWeight = FontWeight.Bold)
                        }
                    }
                }
            } else {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    GiftGlyphView(
                        gift = Gift(id = fx.giftId, name = fx.giftName, price = fx.total, icon = fx.icon),
                        size = if (big) 38 else 28,
                        serverUrl = serverUrl,
                    )
                    Spacer(Modifier.width(8.dp))
                    Row(
                        modifier = Modifier.weight(1f, fill = false),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(fx.fromName, color = c.name, fontSize = if (big) 16.sp else 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(" 送出 ", color = Color(0xFFB8C4D9), fontSize = if (big) 14.sp else 12.sp, maxLines = 1)
                        Text(fx.giftName, color = Color.White, fontSize = if (big) 16.sp else 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Spacer(Modifier.width(8.dp))
                    Text("×${fx.count}", color = c.count, fontSize = if (big) 20.sp else 16.sp, fontWeight = FontWeight.Bold)
                    if (fx.combo > 1) {
                        Spacer(Modifier.width(6.dp))
                        ComboBadge(fx.combo, giant = false)
                    }
                }
            }
        }
    }
}

@Composable
private fun ComboBadge(combo: Int, giant: Boolean) {
    Box(
        modifier = Modifier
            .background(Color(0xCC7F1D1D), RoundedCornerShape(20.dp))
            .padding(horizontal = if (giant) 12.dp else 8.dp, vertical = if (giant) 6.dp else 3.dp),
    ) {
        Text(
            "🔥 连击 $combo",
            color = Color(0xFFFFE9A8),
            fontSize = if (giant) 16.sp else 11.sp,
            fontWeight = FontWeight.Bold,
        )
    }
}

/* ----------------------------- 烟花 / 通用 ----------------------------- */

private data class FireworkBurst(val at: Long, val x: Float, val y: Float, val radius: Float, val hue: Int)

private val FIREWORK_COLORS = listOf(
    Color(0xFFFFD60A),
    Color(0xFFFF6B6B),
    Color(0xFF6BCBEF),
    Color(0xFFB388FF),
    Color(0xFF69F0AE),
    Color.White,
)

private fun fxSeed(seed: Long, i: Int): Float {
    var x = seed * 9301L + i * 49297L + 233280L
    x = x xor (x shl 13)
    x = x xor (x shr 7)
    x = x xor (x shl 17)
    val n = (x and 0x7FFFFFFFL).toFloat() / 0x7FFFFFFF.toFloat()
    return n
}

@Composable
private fun FireworksCanvas(
    uid: Long,
    widthPx: Float,
    heightPx: Float,
    durationMs: Int,
    rounds: Int,
    count: Int,
    hue: Int,
    yMinFrac: Float,
    yMaxFrac: Float,
    radiusFrac: Float,
    gapMs: Int,
) {
    val elapsed = remember(uid) { mutableLongStateOf(-1L) }
    LaunchedEffect(uid) {
        val start = withFrameNanos { it }
        while (true) {
            withFrameNanos { now -> elapsed.longValue = (now - start) / 1_000_000L }
            if (elapsed.longValue > durationMs + 1200L) break
        }
    }
    val bursts = remember(uid, widthPx, heightPx, rounds) {
        val lo = min(yMinFrac, yMaxFrac)
        List(rounds) { i ->
            FireworkBurst(
                at = i * gapMs.toLong(),
                x = widthPx * (0.18f + 0.64f * fxSeed(uid, i)),
                y = heightPx * (lo + (yMaxFrac - yMinFrac) * fxSeed(uid, i + 10)),
                radius = widthPx * radiusFrac * (0.85f + 0.3f * fxSeed(uid, i + 20)),
                hue = i + hue,
            )
        }
    }
    val dotPx = with(LocalDensity.current) { 2.4.dp.toPx() }
    Canvas(Modifier.fillMaxSize()) {
        val t = elapsed.longValue
        if (t < 0) return@Canvas
        for (b in bursts) {
            val local = t - b.at
            if (local < 0L || local > 1200L) continue
            val p = (local / 1000f).coerceIn(0f, 1f)
            val ease = 1f - (1f - p) * (1f - p) * (1f - p)
            val center = Offset(b.x, b.y)
            // 扩散光环
            if (p < 0.9f) {
                val ringAlpha = 0.35f * (1f - p / 0.9f)
                drawCircle(
                    color = Color.White.copy(alpha = ringAlpha),
                    radius = b.radius * ease * 1.18f,
                    center = center,
                    style = Stroke(width = 3f),
                )
            }
            // 中心闪光
            if (p < 0.35f) {
                val a = 1f - p / 0.35f
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(Color.White.copy(alpha = a), Color(0x00FFFFFF)),
                        center = center,
                        radius = b.radius * 0.55f,
                    ),
                    radius = b.radius * 0.55f,
                    center = center,
                )
            }
            // 火花
            val sparkAlpha = when {
                p < 0.03f -> p / 0.03f
                p < 0.7f -> 1f
                else -> ((1f - p) / 0.3f).coerceAtLeast(0f)
            }
            for (i in 0 until count) {
                val angle = ((360f / count) * i + b.hue * 37f) * PI.toFloat() / 180f
                val dist = b.radius * ease * (0.72f + 0.28f * fxSeed(uid + b.hue, i + 40))
                val sx = b.x + cos(angle) * dist
                val sy = b.y + sin(angle) * dist
                val color = FIREWORK_COLORS[(i + b.hue) % FIREWORK_COLORS.size].copy(alpha = sparkAlpha)
                drawCircle(color = color, radius = dotPx * (0.8f + 0.7f * (1f - p)), center = Offset(sx, sy))
            }
        }
    }
}

@Composable
private fun rememberShowProgress(uid: Long, durationMs: Int): Animatable<Float, AnimationVector1D> {
    val t = remember(uid) { Animatable(0f) }
    LaunchedEffect(uid) { t.animateTo(1f, tween(durationMs, easing = LinearEasing)) }
    return t
}

/* ----------------------------- 图标 ----------------------------- */

@Composable
private fun FxGlyph(
    bmp: ImageBitmap?,
    emoji: String,
    size: Dp,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier.then(Modifier.size(size)),
        contentAlignment = Alignment.Center,
    ) {
        if (bmp != null) {
            Image(
                bitmap = bmp,
                contentDescription = null,
                contentScale = ContentScale.Fit,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Text(
                text = emoji,
                fontSize = (size.value * 0.82f).sp,
                lineHeight = (size.value * 1.05f).sp,
            )
        }
    }
}

private fun giftIconEmoji(giftId: String, icon: String): String {
    val v = icon.trim()
    val isUrl = v.startsWith("http://") || v.startsWith("https://") || v.startsWith("/") ||
        v.startsWith("./") || v.startsWith("data:image")
    return if (v.isNotEmpty() && !isUrl) v else giftEmoji(giftId)
}

@Composable
private fun rememberGiftBitmap(icon: String, serverUrl: String): ImageBitmap? {
    val v = icon.trim()
    val isUrl = v.startsWith("http://") || v.startsWith("https://") || v.startsWith("/") ||
        v.startsWith("./") || v.startsWith("data:image")
    val url = when {
        v.startsWith("http") || v.startsWith("data:") -> v
        v.startsWith("/") && serverUrl.isNotBlank() -> serverUrl.trimEnd('/') + v
        v.startsWith("./") && serverUrl.isNotBlank() -> serverUrl.trimEnd('/') + "/" + v.removePrefix("./")
        else -> ""
    }
    var bmp by remember(url) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(url, isUrl) {
        if (!isUrl || url.isBlank() || v.startsWith("data:")) return@LaunchedEffect
        bmp = withContext(Dispatchers.IO) {
            runCatching {
                val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
                conn.connectTimeout = 5000
                conn.readTimeout = 8000
                conn.inputStream.use { BitmapFactory.decodeStream(it)?.asImageBitmap() }
            }.getOrNull()
        }
    }
    return bmp
}

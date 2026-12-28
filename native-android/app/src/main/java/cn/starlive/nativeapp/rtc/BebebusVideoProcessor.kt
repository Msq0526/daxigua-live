package cn.starlive.nativeapp.rtc

import android.content.Context
import android.graphics.Matrix
import android.os.Handler
import android.os.Looper
import android.util.Log
import io.bebebus.livebeauty.LiveBeautyProcessor
import org.webrtc.JavaI420Buffer
import org.webrtc.RendererCommon
import org.webrtc.TextureBufferImpl
import org.webrtc.VideoFrame
import org.webrtc.VideoProcessor
import org.webrtc.VideoSink
import org.webrtc.YuvConverter
import java.nio.ByteBuffer

/**
 * WebRTC VideoSource → Bebebus（人脸美颜/妆效/滤镜）→ WebRTC 下游 sink。
 *
 * Bebebus 的 processOes/process 返回的是引擎内部复用的一张 GL 纹理，不能直接作为
 * 异步编码队列里的 VideoFrame 永久持有。首版按 Bebebus 的建议在 GL 线程用 YuvConverter
 * 转成 I420 再交给 WebRTC，保证帧生命周期安全；后续再换成应用自有纹理池。
 *
 * 同时实现 two-arg onFrameCaptured（VideoSource 当前实际调用的是这个重载）。
 */
class BebebusVideoProcessor(
    private val context: Context,
    private val beauty: LiveBeautyProcessor,
) : VideoProcessor {
    private var sink: VideoSink? = null
    private var glReady = false
    @Volatile
    private var beautyEnabled = true
    @Volatile
    var mirror: Boolean = false

    private val glHandler = Handler(Looper.getMainLooper())
    private val yuvConverter = YuvConverter()

    fun setBeautyEnabled(enabled: Boolean) {
        beautyEnabled = enabled
    }

    override fun setSink(sink: VideoSink?) {
        this.sink = sink
    }

    override fun onCapturerStarted(success: Boolean) {
        // 初始化推迟到第一帧：此时 CaptureThread 的 EGL 上下文已 current。
    }

    override fun onCapturerStopped() {
        if (glReady) {
            try {
                beauty.onGlReleased(true)
            } catch (e: Exception) {
                Log.w(TAG, "bebebus onGlReleased failed", e)
            }
            glReady = false
        }
    }

    override fun onFrameCaptured(frame: VideoFrame) {
        onFrameCaptured(
            frame,
            VideoProcessor.FrameAdaptationParameters(
                0,
                0,
                frame.buffer.width,
                frame.buffer.height,
                frame.buffer.width,
                frame.buffer.height,
                frame.timestampNs,
                false,
            ),
        )
    }

    override fun onFrameCaptured(frame: VideoFrame, params: VideoProcessor.FrameAdaptationParameters) {
        if (params.drop) return
        val buffer = frame.buffer
        if (!beautyEnabled || buffer !is VideoFrame.TextureBuffer) {
            forward(frame, params)
            return
        }
        if (!glReady) {
            try {
                beauty.onGlCreated(context.applicationContext)
                glReady = true
            } catch (e: Exception) {
                Log.e(TAG, "bebebus onGlCreated failed", e)
                beautyEnabled = false
                forward(frame, params)
                return
            }
        }

        val outTexture: Int
        try {
            outTexture = if (buffer.type == VideoFrame.TextureBuffer.Type.OES) {
                beauty.processOes(
                    buffer.textureId,
                    RendererCommon.convertMatrixFromAndroidGraphicsMatrix(buffer.transformMatrix),
                    buffer.width,
                    buffer.height,
                    frame.timestampNs,
                )
            } else {
                beauty.process(buffer.textureId, buffer.width, buffer.height, frame.timestampNs)
            }
        } catch (e: Exception) {
            Log.e(TAG, "bebebus process failed", e)
            forward(frame, params)
            return
        }
        if (outTexture == 0) {
            forward(frame, params)
            return
        }

        val wrappedTexture = TextureBufferImpl(
            buffer.width,
            buffer.height,
            VideoFrame.TextureBuffer.Type.RGB,
            outTexture,
            Matrix(),
            glHandler,
            yuvConverter,
            Runnable { /* Bebebus 管理输出纹理生命周期，不能在这里删除 */ },
        )
        var i420: VideoFrame.I420Buffer? = null
        var handedOff = false
        try {
            i420 = yuvConverter.convert(wrappedTexture)
            if (i420 == null) {
                forward(frame, params)
                return
            }
            if (mirror) {
                flipI420(i420, frame.rotation)
            }
            // Bebebus 输出和输入同尺寸；保持原 rotation 元数据，让 WebRTC 渲染/编码处理旋转。
            val outFrame = VideoFrame(i420, frame.rotation, frame.timestampNs)
            handedOff = true
            try {
                val adapted = VideoProcessor.applyFrameAdaptationParameters(outFrame, params)
                if (adapted != null) {
                    sink?.onFrame(adapted)
                    adapted.release()
                }
            } finally {
                outFrame.release()
            }
        } catch (e: Exception) {
            Log.e(TAG, "bebebus output conversion failed", e)
            forward(frame, params)
        } finally {
            if (!handedOff) i420?.release()
            wrappedTexture.release()
        }
    }

    private fun forward(frame: VideoFrame, params: VideoProcessor.FrameAdaptationParameters) {
        val adapted = VideoProcessor.applyFrameAdaptationParameters(frame, params)
        if (adapted != null) {
            sink?.onFrame(adapted)
            adapted.release()
        }
    }

    /**
     * 显示方向水平镜像：WebRTC buffer 是横向传感器坐标，rotation 90/270 时源图 Y 轴对应屏幕 X。
     * 这里只改 I420 内容，不改 rotation 元数据。
     */
    private fun flipI420(buffer: VideoFrame.I420Buffer, rotation: Int) {
        val rot = ((rotation % 360) + 360) % 360
        val flipX = rot == 0 || rot == 180
        val width = buffer.width
        val height = buffer.height
        copyPlane(buffer.dataY, buffer.strideY, width, height, flipX)
        val cw = (width + 1) / 2
        val ch = (height + 1) / 2
        copyPlane(buffer.dataU, buffer.strideU, cw, ch, flipX)
        copyPlane(buffer.dataV, buffer.strideV, cw, ch, flipX)
    }

    private fun copyPlane(plane: ByteBuffer, stride: Int, width: Int, height: Int, flipX: Boolean) {
        if (flipX) {
            for (y in 0 until height) {
                val base = y * stride
                for (x in 0 until width / 2) {
                    val a = base + x
                    val b = base + (width - 1 - x)
                    val t = plane.get(a)
                    plane.put(a, plane.get(b))
                    plane.put(b, t)
                }
            }
        } else {
            for (y in 0 until height / 2) {
                val a = y * stride
                val b = (height - 1 - y) * stride
                for (x in 0 until width) {
                    val t = plane.get(a + x)
                    plane.put(a + x, plane.get(b + x))
                    plane.put(b + x, t)
                }
            }
        }
    }

    companion object {
        private const val TAG = "BebebusVideoProc"
    }
}

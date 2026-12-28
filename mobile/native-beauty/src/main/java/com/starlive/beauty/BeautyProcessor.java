package com.starlive.beauty;

import android.util.Log;

import com.oney.WebRTCModule.videoEffects.VideoFrameProcessor;

import org.webrtc.JavaI420Buffer;
import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoFrame;

import java.nio.ByteBuffer;

/**
 * Android 端自研美颜管线：
 *   ML Kit 人脸检测（异步，写 FaceResultCache）
 *   → 美白/磨皮/红润/对比度/饱和度/锐化（I420 + GPU 双边滤波）
 *   → 瘦脸/大眼（局部反变形采样）
 *
 * RNW 155 的 ProcessorProvider 会为每条推流轨道 new 一个 processor，
 * 参数从进程级 BeautySettings 同步，所以多个轨道（主直播 / 连麦 / 私密通话）都能生效。
 */
public class BeautyProcessor implements VideoFrameProcessor {
    private static final String TAG = "BeautyProcessor";

    private final FaceDetectionProcessor faceDetection = new FaceDetectionProcessor();
    private final ImageAdjustmentProcessor imageAdjustment = new ImageAdjustmentProcessor();
    private final FaceWarpProcessor faceWarp = new FaceWarpProcessor();
    private long appliedVersion = -1L;
    private boolean mirrorEnabled = false;

    @Override
    public VideoFrame process(VideoFrame frame, SurfaceTextureHelper textureHelper) {
        syncSettings();
        VideoFrame f = faceDetection.process(frame, textureHelper);
        VideoFrame adjusted = imageAdjustment.process(f, textureHelper);
        VideoFrame warped = faceWarp.process(adjusted, textureHelper);
        // 中间帧如果不是原始帧（或是经过其它处理生成的新帧），由这里释放；
        // 原始输入帧由 VideoEffectProcessor 释放。
        if (adjusted != frame && adjusted != warped) {
            adjusted.release();
        }
        // 镜像放在管线最后：预览和 WHIP 编码共用这个输出，开关就是观众也一起翻转。
        if (mirrorEnabled) {
            VideoFrame mirrored = mirrorFrame(warped);
            if (mirrored != null) {
                if (warped != frame) {
                    warped.release();
                }
                return mirrored;
            }
        }
        // RNW 155 的 VideoEffectProcessor 会先 retain 输入帧，再 release 输入帧、
        // 最后 release 输出帧。处理器如果原样把输入帧作为输出返回，引用计数会被
        // 多减一次，触发 "release() called on an object with refcount < 1"。
        // 所以这里把输入帧再 retain 一次，作为“新输出帧”的那一份引用交出去。
        if (warped == frame) {
            frame.retain();
        }
        return warped;
    }

    private void syncSettings() {
        long version = BeautySettings.version();
        if (version == appliedVersion) {
            return;
        }
        appliedVersion = version;

        boolean enabled = BeautySettings.enabled();
        mirrorEnabled = BeautySettings.mirror();
        float smooth = BeautySettings.smooth();
        float white = BeautySettings.white();
        float pink = BeautySettings.pink();
        float slim = BeautySettings.slim();
        float eye = BeautySettings.eye();
        float sharpen = BeautySettings.sharpen();
        float contrast = BeautySettings.contrast();
        float saturation = BeautySettings.saturation();

        boolean needsFace = smooth > 0.001f || white > 0.001f || pink > 0.001f
                || slim > 0.001f || eye > 0.001f;
        faceDetection.setEnabled(enabled && needsFace);
        faceWarp.setParams(enabled, slim, eye);

        float contrastFactor = 1.0f + contrast * 0.35f;
        float saturationFactor = 1.0f + saturation * 0.50f;
        // 多保留原始高频纹理，降低磨皮塑料感；white/pink 仍可单独生效。
        float smoothingMix = 1.0f - smooth * 0.75f;
        boolean smoothingActive = smooth > 0.001f || white > 0.001f || pink > 0.001f;

        imageAdjustment.setEnabled(enabled);
        imageAdjustment.updateConfig(
                0.0f, contrastFactor, saturationFactor, 0.0f,
                smoothingActive, 3.0f, 2.0f, 2, smoothingMix, white, true);
        imageAdjustment.updateSkinMaskConfig(true, 0, true, true);
        imageAdjustment.updateSkinExtras(pink, sharpen);
    }

    /**
     * 水平镜像一帧，保持原始 rotation/timestamp。
     *
     * 摄像头 buffer 是横向传感器坐标，显示时再按 rotation 旋转：
     * rotation 0/180 时左右翻转源图 X；rotation 90/270 时源图 Y 对应屏幕 X，
     * 所以要翻转源图 Y，否则在竖屏前摄上会变成上下翻而不是左右翻。
     */
    private VideoFrame mirrorFrame(VideoFrame src) {
        VideoFrame.I420Buffer in = null;
        boolean releaseIn = false;
        try {
            VideoFrame.Buffer buffer = src.getBuffer();
            if (buffer instanceof VideoFrame.I420Buffer) {
                in = (VideoFrame.I420Buffer) buffer;
            } else {
                in = buffer.toI420();
                releaseIn = true;
            }
            if (in == null) {
                return null;
            }
            int width = in.getWidth();
            int height = in.getHeight();
            if (width <= 0 || height <= 0) {
                return null;
            }
            JavaI420Buffer out = JavaI420Buffer.allocate(width, height);
            int rotation = ((src.getRotation() % 360) + 360) % 360;
            boolean flipSourceX = rotation == 0 || rotation == 180;
            copyPlane(in.getDataY(), in.getStrideY(), out.getDataY(), out.getStrideY(),
                    width, height, flipSourceX);
            int chromaWidth = (width + 1) / 2;
            int chromaHeight = (height + 1) / 2;
            copyPlane(in.getDataU(), in.getStrideU(), out.getDataU(), out.getStrideU(),
                    chromaWidth, chromaHeight, flipSourceX);
            copyPlane(in.getDataV(), in.getStrideV(), out.getDataV(), out.getStrideV(),
                    chromaWidth, chromaHeight, flipSourceX);
            return new VideoFrame(out, rotation, src.getTimestampNs());
        } catch (Exception e) {
            Log.w(TAG, "mirror frame failed", e);
            return null;
        } finally {
            if (releaseIn && in != null) {
                try {
                    in.release();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private static void copyPlane(ByteBuffer src, int srcStride,
                                  ByteBuffer dst, int dstStride,
                                  int width, int height, boolean flipX) {
        if (flipX) {
            for (int y = 0; y < height; y++) {
                int sBase = y * srcStride;
                int dBase = y * dstStride;
                for (int x = 0; x < width; x++) {
                    dst.put(dBase + x, src.get(sBase + (width - 1 - x)));
                }
            }
        } else {
            for (int y = 0; y < height; y++) {
                int sBase = (height - 1 - y) * srcStride;
                int dBase = y * dstStride;
                for (int x = 0; x < width; x++) {
                    dst.put(dBase + x, src.get(sBase + x));
                }
            }
        }
    }

    @Override
    public void release() {
        try {
            faceDetection.release();
        } catch (Exception ignored) {
        }
        try {
            imageAdjustment.cleanup();
        } catch (Exception ignored) {
        }
        try {
            faceWarp.release();
        } catch (Exception ignored) {
        }
    }
}

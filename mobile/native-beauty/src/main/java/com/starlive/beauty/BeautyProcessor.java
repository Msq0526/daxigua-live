package com.starlive.beauty;

import com.oney.WebRTCModule.videoEffects.VideoFrameProcessor;

import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoFrame;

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
    private final FaceDetectionProcessor faceDetection = new FaceDetectionProcessor();
    private final ImageAdjustmentProcessor imageAdjustment = new ImageAdjustmentProcessor();
    private final FaceWarpProcessor faceWarp = new FaceWarpProcessor();
    private long appliedVersion = -1L;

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
        // smooth=0 时 mix=1，只保留纹理/蒙版，不实际磨皮；white/pink 仍可单独生效。
        float smoothingMix = 1.0f - smooth * 0.85f;
        boolean smoothingActive = smooth > 0.001f || white > 0.001f || pink > 0.001f;

        imageAdjustment.setEnabled(enabled);
        imageAdjustment.updateConfig(
                0.0f, contrastFactor, saturationFactor, 0.0f,
                smoothingActive, 3.0f, 2.0f, 3, smoothingMix, white, true);
        imageAdjustment.updateSkinMaskConfig(true, 0, true, true);
        imageAdjustment.updateSkinExtras(pink, sharpen);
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

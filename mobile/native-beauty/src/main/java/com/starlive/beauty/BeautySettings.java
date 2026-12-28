package com.starlive.beauty;

/**
 * 进程内共享的美颜参数。RNW 155 的 ProcessorProvider 每次建链路都会 new 一个
 * VideoFrameProcessor，所以不能把参数放在单个 processor 实例里；JS 改滑杆时
 * 更新这里，所有在用的 BeautyProcessor 下一帧通过 version 感知并同步。
 */
final class BeautySettings {
    private BeautySettings() {
    }

    private static final Object LOCK = new Object();
    private static volatile long version = 0L;
    private static volatile boolean enabled = false;
    /** 是否把最终画面左右镜像；关闭时保持当前观众视角。 */
    private static volatile boolean mirror = false;
    private static volatile float smooth = 0f;
    private static volatile float white = 0f;
    private static volatile float pink = 0f;
    private static volatile float slim = 0f;
    private static volatile float eye = 0f;
    private static volatile float sharpen = 0f;
    private static volatile float contrast = 0f;
    private static volatile float saturation = 0f;

    static void update(boolean enabled, boolean mirror,
                       float smooth, float white, float pink,
                       float slim, float eye,
                       float sharpen, float contrast, float saturation) {
        synchronized (LOCK) {
            BeautySettings.enabled = enabled;
            BeautySettings.mirror = mirror;
            BeautySettings.smooth = clamp01(smooth);
            BeautySettings.white = clamp01(white);
            BeautySettings.pink = clamp01(pink);
            BeautySettings.slim = clamp01(slim);
            BeautySettings.eye = clamp01(eye);
            BeautySettings.sharpen = clamp01(sharpen);
            BeautySettings.contrast = clamp01(contrast);
            BeautySettings.saturation = clamp01(saturation);
            version++;
        }
    }

    static long version() {
        return version;
    }

    static boolean enabled() {
        return enabled;
    }

    static boolean mirror() {
        return mirror;
    }

    static float smooth() {
        return smooth;
    }

    static float white() {
        return white;
    }

    static float pink() {
        return pink;
    }

    static float slim() {
        return slim;
    }

    static float eye() {
        return eye;
    }

    static float sharpen() {
        return sharpen;
    }

    static float contrast() {
        return contrast;
    }

    static float saturation() {
        return saturation;
    }

    private static float clamp01(float v) {
        return Math.max(0.0f, Math.min(1.0f, v));
    }
}

package com.starlive.beauty;

import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.module.annotations.ReactModule;
import com.oney.WebRTCModule.videoEffects.ProcessorProvider;

/**
 * JS 侧 NativeModules.Beauty：
 * - 模块创建时把 "starlive-beauty" 注册到 RNW 的 ProcessorProvider；
 * - setParams 更新进程共享的 BeautySettings，所有在用的推流轨道下一帧生效。
 */
@ReactModule(name = BeautyModule.NAME)
public class BeautyModule extends ReactContextBaseJavaModule {
    public static final String NAME = "Beauty";
    public static final String PROCESSOR_NAME = "starlive-beauty";

    public BeautyModule(ReactApplicationContext reactContext) {
        super(reactContext);
        ProcessorProvider.addProcessor(PROCESSOR_NAME, new BeautyProcessorFactory());
    }

    @Override
    public String getName() {
        return NAME;
    }

    @ReactMethod
    public void setParams(ReadableMap params) {
        if (params == null) {
            return;
        }
        boolean enabled = params.hasKey("enabled") && params.getBoolean("enabled");
        boolean mirror = params.hasKey("mirror") && params.getBoolean("mirror");
        BeautySettings.update(
                enabled,
                mirror,
                readPercent(params, "smooth"),
                readPercent(params, "white"),
                readPercent(params, "pink"),
                readPercent(params, "slim"),
                readPercent(params, "eye"),
                readPercent(params, "sharpen"),
                readPercent(params, "contrast"),
                readPercent(params, "saturation"));
    }

    private static float readPercent(ReadableMap params, String key) {
        if (!params.hasKey(key)) {
            return 0.0f;
        }
        double value = params.getDouble(key);
        return (float) Math.max(0.0, Math.min(100.0, value)) / 100.0f;
    }
}

# WebRTC JNI 通过反射/类名查找，不混淆。
-keep class org.webrtc.** { *; }
-dontwarn org.webrtc.**

# jitsi-webrtc 155 的原生 JNI_OnLoad 会查找 org.jni_zero.JniZero；R8 不能裁掉它。
-keep class org.jni_zero.** { *; }
-keep class org.chromium.** { *; }
-dontwarn org.jni_zero.CommonApisJni
-dontwarn org.jni_zero.JniZeroJni

# ONNX Runtime 的 telemetry 类由 JNI 反向查找；保留其类名与方法名。
-keep class ai.onnxruntime.telemetry.** { *; }
-dontwarn ai.onnxruntime.telemetry.**


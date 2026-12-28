# App 端开播美颜（Android）

适用范围：Android App 开播页（`mobile/src/screens/BroadcastScreen.tsx`）摄像头推流前的本地美颜。iOS 未实现，Web 端未启用。

## 当前能力

- 肤质：磨皮、美白、红润、清晰（锐化）、对比度、饱和度。
- 脸型：瘦脸、大眼。
- 一键风格：自然、白净、粉嫩（只是参数预设，不是独立的 LUT 滤镜）。
- 预览与 WHIP 推流共用同一套滤镜，观众看到的效果与主播预览一致。

## 原生实现

- 源码：`mobile/native-beauty/src/main/java/com/starlive/beauty/`（Git 跟踪，不放在被忽略的 `mobile/android/`）。
- 接入方式：`mobile/plugins/withStarliveBeauty.js` 在 `expo prebuild` 时把源码目录、ML Kit 依赖和 `BeautyPackage` 注册进生成的 Android 工程。
- 处理器名：`starlive-beauty`（挂在 `react-native-webrtc` 的 `ProcessorProvider` / videoEffects 管道）。
- 人脸检测：Google ML Kit Face Detection（bundled 版本，离线、本地推理），结果异步写入 `FaceResultCache`。
- 图像处理：I420 颜色/美白/磨皮与锐化；双边滤波磨皮使用 OpenGL ES；瘦脸/大眼使用局部反变形采样。
- 第三方声明见 `mobile/native-beauty/THIRD_PARTY_NOTICES.md`。

## 体积与限制

- 本次实测：arm64 release APK 约 48.8MB，比当前设备上已安装的 1.7.1 包（约 36.0MB）大 **约 12.8MB**。其中 ML Kit 的 `libface_detector_v2_jni.so` 约 8.5MB，bundled 模型约 4.4MB；ML Kit 官方文档的 6.9MB 是更理想条件下的估算，实际 bundling 更大。
- 瘦脸/大眼目前是按人脸框和眼睛位置做的平滑椭圆近似，不是高精度 3D 网格变形；后续可继续用检测出的脸部轮廓优化。
- 美妆、贴纸、虚拟背景尚未接入；人脸轮廓数据已经采集，留给后续使用。
- 隐私：人脸检测和图像处理全部在手机本地完成，不上传视频帧。

## 后续构建

`expo prebuild --clean` 会自动应用 config plugin，不需要手工复制原生文件。仍按原方式构建 APK：

```bash
cd mobile
npx expo prebuild --platform android --clean
bash scripts/android-fix.sh
cd android && ./gradlew assembleRelease
```

## 已踩过的坑（回归注意）

- **R8 会删掉 ML Kit 的 ComponentRegistrar 无参构造**：只保留类名不够，`ComponentDiscovery` 反射实例化会报 `NoSuchMethodException`，随后开播/创建人脸检测器时 NPE。`app.json` 的 `extraProguardRules` 里必须保留 `-keep class * implements com.google.firebase.components.ComponentRegistrar { *; }`。
- **GPU 磨皮必须还原 EGL 上下文**：美颜会在采集线程上切到自己的 pbuffer 上下文；调用结束后若没有切回 WebRTC 原来的上下文，下一帧 `SurfaceTextureHelper.updateTexImage()` 会报 `invalid current EGLContext` 并崩溃。`BilateralSmoother` 现在用 `EGL14` 保存/恢复原上下文。
- **RNW 155 的直通帧引用计数**：`VideoEffectProcessor.onFrameCaptured()` 会 retain 输入帧，再分别 release 输入帧和输出帧；处理器如果原样把输入帧当输出返回，就会多减一次引用，触发 `release() called on an object with refcount < 1`。`BeautyProcessor` 在 `warped == frame` 时会再 retain 一次。
## 自然度调优

- 默认参数改为更自然的强度：磨皮 30、美白 40、红润 8、清晰 8、瘦脸 12、大眼 8。
- 美白不再整块平提：提亮上限 90，按亮度做暗部/高光保护，避免眉毛一起变白；滑块拉到 100 时能到抖音/快手那种明显的美白强度，平时仍可调低。
- 脸部蒙版从 75% 半径就开始渐隐，外羽化扩大到人脸高度的 14%，减少脸和脖子/头发之间的硬边界。
- 磨皮迭代 3 → 2，保留更多原始纹理；旧的 `beauty.params.v1` 不再读取，升级后使用新的 `v2` 默认值。
- 一键风格也同步调轻：自然/白净/粉嫩都按新的强度体系重新配置。- 眼睛/嘴唇的保护区域从三个大圆改为贴合 ML Kit 眼睛轮廓和唇形轮廓的小椭圆，强美白下不再留下三块原色圆斑。
## 左右镜像开关

- 美颜面板新增“左右镜像”开关（默认关闭，保持当前观众视角）。
- 打开后对最终输出帧做水平翻转，预览与 WHIP 推流同时生效，主播和观众看到的是同一方向。
- 翻转放在美颜/瘦脸之后，通过源的 X/Y 轴翻转配合 VideoFrame rotation 实现，不改变帧的旋转元数据；陀螺仪不参与左右镜像。
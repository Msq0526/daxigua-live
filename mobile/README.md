# StarLive 移动端（Android，React Native / Expo）

第一版目标：**能装、能看、能发弹幕、能送礼、能充值下单**。已在内置模拟器（Pixel_6, Android 15）实测通过。

## 一、当前实现的功能

| 模块 | 说明 | 状态 |
|---|---|---|
| 登录 / 注册 | 账号密码，token 存 AsyncStorage，走 `Authorization: Bearer` | ✅ |
| 广场 | `GET /api/room/list`，8 秒轮询，直播中/未开播角标 | ✅ |
| 直播间 | HLS 播放（`/hls/<key>/index.m3u8`），房间信息、在线人数、公告 | ✅ |
| 弹幕 | 历史 `GET /api/danmaku/recent`；发送 `POST /api/danmaku/send`；实时接收走 Socket.IO `danmaku` 事件 | ✅ |
| 送礼 | `POST /api/gift/send`，送礼后刷新余额，广播以“系统”消息上屏 | ✅ |
| 我的 | 余额、充值比例、收款码（支付宝/微信切换）、下单、订单状态、声明已转账、退出 | ✅ |
| 检查更新 | 「我的」里对比服务器最新安装包（`GET /api/system/app-latest`），有新版在 App 内下载（进度 / 可取消）并调起系统安装器覆盖安装；启动后自动检查一次 | ✅ |
| 推流（主播端） | 未做。需要 CameraX + RTMP，见「四、下一步」 | ❌ |

## 二、目录结构

```
mobile/
├─ App.tsx                    # 入口：AuthProvider + 简易 tab 导航（广场/我的 + 直播间）
├─ src/config.ts              # API/媒体地址（关键：模拟器用 10.0.2.2，真机改局域网 IP）
├─ src/api/client.ts          # fetch 封装（Bearer + 统一错误）、各业务接口
├─ src/auth/AuthContext.tsx   # 登录态、token 持久化、启动时校验
├─ src/screens/LoginScreen.tsx
├─ src/screens/ListScreen.tsx
├─ src/screens/RoomScreen.tsx # 播放 + 弹幕 + 礼物
├─ src/screens/MeScreen.tsx   # 余额 / 充值 / 订单
├─ src/components/VideoPlayer.tsx  # expo-video 封装
├─ scripts/android-fix.sh     # 原生工程补丁（npm install / prebuild 后必跑）
└─ android/                   # expo prebuild 生成的原生工程（可删可重建）
```

## 三、构建与安装

```bash
cd live-platform/mobile
export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH"

# 1) 依赖（改动过 node_modules，装完必须跑补丁脚本）
npm install
bash scripts/android-fix.sh

# 2) 生成原生工程（会覆盖 android/，所以补丁要在 prebuild 之后再跑一次）
npx expo prebuild --platform android --clean
bash scripts/android-fix.sh

# 3) 打包（release 用 debug keystore 签名，可直接安装）
export JAVA_HOME=$(/usr/libexec/java_home -v 17)
export ANDROID_HOME=$HOME/Library/Android/sdk
cd android
./gradlew assembleRelease --no-daemon -x lint -x :expo:generateReleaseLintModel

# 产物：android/app/build/outputs/apk/release/app-release.apk（约 25MB）
```

安装到已连接的设备/模拟器：

```bash
$ANDROID_HOME/platform-tools/adb install -r android/app/build/outputs/apk/release/app-release.apk
$ANDROID_HOME/platform-tools/adb shell am start -n cn.starlive.app/.MainActivity
```

## 四、地址配置（最容易踩的坑）

`src/config.ts` 里：

```ts
const HOST = Platform.OS === "android" ? "10.0.2.2" : "localhost";
```

- **Android 模拟器**：`10.0.2.2` 才是宿主机；`127.0.0.1` 指的是模拟器自己 → 白屏/播放失败。
- **真机**：改成电脑局域网 IP（如 `192.168.1.10`），手机和电脑同一 WiFi。
- 后端返回的播放地址是 `http://127.0.0.1:3000/hls/...`，所以代码里有 `normalizeMediaUrl()` 把 host 换掉；上线时后端应直接返回公网域名。

## 五、已知限制 / 下一步

1. **主播端推流没做**：Android 端需要 `CameraX` 采集 + `RTMP` 推流（或用 `react-native-nodemediaclient`）+ 免费滤镜（GPUImage 风格 LUT/磨皮）。这是 P2 的主体工作量。
2. **播放只有 HLS**：Web 端已有 WebRTC(WHEP) 低延迟，RN 侧要接 `react-native-webrtc` 才能上 WHEP；当前 HLS 延迟约 2–4 秒（LL-HLS）。
3. **iOS 未做**：仓库只有 Android 工程；iOS 需要 macOS 上 `expo prebuild --platform ios` + 签名。
4. **签名**：现在用 debug keystore，正式分发要生成自己的 keystore 并改 `android/app/build.gradle` 的 `signingConfigs.release`。

## 六、本机构建时打过的补丁（都在 scripts/android-fix.sh 里）

| 补丁 | 原因 |
|---|---|
| `react-native/gradle/libs.versions.toml` NDK 27.1 → 28.2.13676358 | 27.1 下载卡在 0 字节，本机已有 28.2 |
| 注释 `@react-native/gradle-plugin` 的 foojay 插件 | 该插件要联网拉 JDK，本机已有 JDK 17 |
| `android/build.gradle`、`android/settings.gradle` 加阿里云镜像 | Maven Central/Google 直连不稳 |
| `android/gradle.properties` 指定 ndkVersion、只编 arm64-v8a | 四架构全编时间翻倍、包体大一倍；只出真机包，x86_64 模拟器装不上（要在模拟器上调试，把 `reactNativeArchitectures` 改成 `arm64-v8a,x86_64` 再编） |
| `~/.gradle/gradle.properties` 注释掉 4 行 proxy | 全局代理指向 127.0.0.1:7897，Java 走代理下 Maven 全部失败（已备份 .bak） |

## 七、实测记录（模拟器 Pixel_6 / Android 15）

| 场景 | 结果 |
|---|---|
| 安装 + 启动 | ✅ 登录页正常渲染，无白屏 |
| 登录 mysqluser1 | ✅ 进入广场，拉到 5 个真实房间，直播中房间有红色角标 |
| 进直播间 | ✅ HLS 彩条测试流正常播放（时间轴推进） |
| 发弹幕 `hello-from-app2` | ✅ 服务端 `/danmaku/recent` 能查到，界面即时上屏 |
| 送礼（小心心 1 币） | ✅ 余额 585 → 584，界面出现“系统：mysqluser1 送出 小心心 ×1”，与数据库一致 |
| 下单 ¥3.00 | ✅ 生成订单 `ord_mwg26bjied838bb4`，300 币，备注码 4H7S3K |
| 点「我已转账」 | ✅ 订单转 `pending_review`，列表显示“待核对” |

（界面截图不随仓库分发。）

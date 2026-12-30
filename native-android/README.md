# 原生 Android 客户端（Kotlin + Compose）

这是 `daxigua-live` Android 端的原生重构版本。正式包沿用旧包名 `cn.starlive.app`，当前版本 `2.0.4` / versionCode `19`，作为旧 RN 版的替代；旧 `mobile/` React Native 工程仍保留在仓库中作为备选和回退，但同一设备上不能同时安装两个 `cn.starlive.app`。

## 当前范围

已完成：

- 账号密码登录、本地 token 只存 Android Keystore 加密存储（Keystore 不可用时仅保留在本次进程内存，不落明文）；公网服务器强制 HTTPS，局域网/本机测试允许 HTTP；登录页默认隐藏服务地址，长按西瓜图标可显示/隐藏
- 注册（按 `/system/features` 自动显示邮箱验证码/邀请码；支持发送邮箱验证码）、注册成功自动登录
- 个人中心：用户资料、余额、累计充值/提现、VIP 状态与会员套餐购买
- 个人资料编辑（昵称/邮箱/头像 URL）与修改密码（改密后自动保存服务端下发的新 token，当前设备不掉线）
- 主播收益页：近 14 天礼物收益、收益趋势、按直播间/送礼榜、最近礼物
- 开播权限申请：首页无权限提示旁 /「我的」页入口打开申请弹窗，展示未申请、审批中、已拒绝（含原因，可重新申请）、已开通；审批中每 5 秒轮询 `/broadcast/my`，通过后自动刷新 `/auth/me` 并放行开播；回到前台也会刷新一次权限，无需重启 App
- 排行榜：房间礼物榜/人气榜、用户收礼榜/消费榜、VIP 榜，支持日榜/周榜/总榜
- 房间红包：发红包（拼手气/平均分）、房间红包列表、抢红包、Socket.IO 红包消息与聊天提示
- 抽奖：房主发起抽奖、观众参与、房主开奖、中奖名单展示、Socket.IO 抽奖消息
- 瓜友圈：仅当后台 `momentsEnabled` 开启时才在底部导航显示；关闭时隐藏入口并禁止停留在瓜圈页
- 影视：后台 `vodEnabled` 开启时显示「影视」底部标签；标签筛选、封面卡片、会员鉴权，上传的视频调用 `/vod/:id/play` 取得播放地址后原生播放
- 底部主导航：首页 / 影视 / 瓜圈 / 排行 / 我的固定在最下方（后台关闭的入口不显示），二级页面保留顶部返回
- 首页直播列表（8 秒轮询）
- 主播 WHIP 推流、摄像头/麦克风采集、H.264 优先、结束推流
  - 低内存或 ≤4 核设备自动用 480x360@24 采集，减少 Bebebus 美颜与 YUV 转换 CPU；高配设备保持 640x480@30
  - 使用 WebRTC 硬件 H.264 编码；CPU 进一步优化方向是 GPU 纹理直通编码器（见性能说明）
- Bebebus 人脸美颜 / 妆效 / 滤镜（服务端：`io.bebebus:live-beauty`）
  - 只启用人脸磨皮、美白、瘦脸、大眼、鼻型、V 脸、口红、腮红、眼影、眼线、眉毛、卧蚕和 10 款 LUT
  - 关闭手势、姿态、背景虚化、头发、AR、贴纸等全部功能
- 观众 WHEP 低延迟播放：最多等待 7 秒连接，连不上自动回退 HLS；HLS 报错后会刷新观看凭据并自动重连最多 3 次，不再直接展示失败；观看心跳单次失败不结束会话；试看剩余时间显示在视频左上角倒计时
- 观看心跳、试看/付费拦截基础处理
- Socket.IO 实时弹幕、在线人数、房间状态、踢出通知；弹幕发送走 REST，REST 轮询作为兜底
- 观众礼物面板：礼物列表、数量选择（1/5/10/66）、送礼、Socket.IO 礼物消息与房间聊天提示
- 礼物全屏特效（2.0.4 迁移自旧 RN 六档）：float (<10) / drive (≥10) / fireworks (≥88) / rocket (≥188) / carteam (≥388) / epic (≥888)，小档并行拖尾、大档排队播放、同人同礼物 2 秒内合并连击；含全屏烟花、火箭升空震动、金币雨与全屏盛典横幅
- 连麦 / 1v1 私密通话（2.0.4 补齐）：麦位申请/审批/上麦、私密通话套餐申请/接通/挂断、通话页与缩小后台保持推流；主播接通后复用直播轨道推第二路 pvo 流，发起者与主播接通后自动进入通话页；通话内容在服务端自动录制双方两路，管理后台「私密通话录像」可回看与下载，仅通话双方和持有 `moderation.private_call` 权限的管理员可看
- 密码强度策略（后台「功能开关 → 密码强度策略」控制，默认关闭）：开启后注册 / 改密必须 ≥10 位且同时含大写字母、小写字母、数字和特殊符号；登录时发现旧密码不达标会被服务端拦下，原生登录页直接切换为强制改密表单，改密成功后才进入首页（旧版 App 会被提示用网页版修改）
- 充值页：支付渠道列表、金额档位、创建订单、收款码二维码与备注码、提交转账核对、充值订单列表；网关 `url` 跳转浏览器、`qrcode` 原生二维码、`form` 内嵌 WebView 支付表单与订单同步
- 提现页：收款账户保存、提现金额与手续费/到账估算、申请提现
- 付费直播：主播端开关与每分钟星币价格；观众端付费房按分钟计费，余额不足暂停并显示「去充值」
- 左右镜像开关（预览与推流同时生效）
- 应用内升级（2.0.2 起）：启动登录后、回到前台时（10 分钟节流）检查 `/api/system/app-latest`；「我的」显示当前版本并支持手动检查更新。发现新版本后在应用内下载到私有目录，校验文件大小，再通过 FileProvider 调起系统安装器；首次需要在系统设置里允许本应用安装未知应用。普通 Android 应用无法静默安装，最终仍需用户确认系统安装。
- 客服悬浮球：主页面右下角显示，点击弹出客服中心；优先使用后台上传的客服二维码，否则用客服 QQ 本地生成二维码；QQ 和二维码都未配置时显示「客服暂未上线」。
- 自定义货币名称：余额、充值、礼物、收益、付费直播等页面统一读取 `/system/config` 的 `currencyName`，不再写死「星币」。

尚未迁移（后续页面）：

- 头像上传（需要服务端上传接口，目前只支持填 URL）
- 管理后台
- 通知与前后台推流

## 构建

需要 JDK 17、Android SDK Platform 37、NDK（本工程当前只编译 arm64-v8a）。

```powershell
cd native-android
.\gradlew.bat :app:assembleRelease -PserverUrl=https://<你的服务器>
```

公网服务器必须使用 `https://`；只有 `192.168.*`、`10.*`、`172.16-31.*`、`.local`、`.lan` 等局域网测试地址允许 HTTP。

`serverUrl` 会写入 BuildConfig，作为首次启动的默认服务器地址；需要切换时，长按登录页的西瓜图标显示/隐藏服务地址。

正式签名不再使用 debug key。一键部署（Docker / 裸机）第一次构建会通过 `mobile/scripts/build-apk.sh` 自动在项目根目录 `signing/` 生成并持久化签名（模板见 [signing/README.md](../signing/README.md)）；已有签名时把自己的 `signing/keystore.properties` 放进去即可复用。直接运行 Gradle 时也可以使用 `native-android/keystore.properties`（已忽略，不提交）或环境变量，提供以下四项；缺少时 `assembleRelease` 会直接失败：

```properties
storeFile=E:/path/to/dxg-release.jks
storePassword=<keystore 密码>
keyAlias=<key alias>
keyPassword=<key 密码>
```

对应的环境变量是 `NATIVE_RELEASE_STORE_FILE`、`NATIVE_RELEASE_STORE_PASSWORD`、`NATIVE_RELEASE_KEY_ALIAS`、`NATIVE_RELEASE_KEY_PASSWORD`。keystore 和密码必须离线备份，不能提交到 Git；丢失后无法继续更新同一 App。旧 RN 发布包曾使用公开的 debug keystore 签名，切换到正式签名后旧用户需要卸载旧版再安装本包。

## 应用内升级说明

- 2.0.1 及更早版本没有升级检查代码，**必须手动安装一次 2.0.2**；从 2.0.2 起，后续版本会在启动/回到前台时自动提示升级。
- 服务器需要提供 `/api/system/app-latest`（已有）和 `/downloads/dxg_v<版本>.apk`。
- 下载使用 OkHttp 写进应用私有目录 `files/apk/`，大小和服务器 `sizeBytes` 不一致会删除并报错；安装由系统签名校验兜底。
- Android 8.0+ 首次升级会跳到「允许安装未知应用」页面，授权后回到 App 点击「安装」；Android 不能对普通 App 静默安装。
- 旧 RN 版仍是 debug 签名，不能覆盖安装到当前正式签名包；旧 RN 用户需要先卸载。

## Bebebus 说明

- 当前使用 GitHub Release `v3.10.6` 的 AAR，位于 `app/libs/live-beauty-3.10.6.aar`。
- 许可证是自定义 MITNC-1.0（包含 NO CLAUDE 条款），分发前请让法务确认，并在正式版本里保留 `BEBEBUS-LICENSE.txt`、`BEBEBUS-NOTICE.txt`。
- 为控制体积，当前只打包了 Bebebus 人脸模型与 LUT/妆效资源；手势、姿态、MODNet、头发分割模型和 `selfie_multiclass_256x256_int8.onnx`（约 4.9MB）被 `androidResources.ignoreAssetsPattern` 排除。
- `libonnxruntime.so` / `libonnxruntime4j_jni.so` 通过 `packaging.jniLibs.excludes` 排除，ONNX 遥测 Provider 也用 manifest `tools:node="remove"` 移除。Bebebus 的 multiclass worker 在加载模型/初始化 ONNX 失败时会自动把 `multiclassHealthy` 设为 false，妆效改走 C++ 回退。
- 当前 release APK 约 33.5MB（此前含 ONNX 原生运行时约 74.8MB）。实测人脸美颜/口红仍生效、推流约 30fps；没有六分类遮挡解析后，唇齿/眼镜边缘的遮挡保护会弱于完整版，后续可再评估自研遮挡或源码裁剪。
- Bebebus 的 AAR 版本与上游源码 tag 不同：源码 tag 到 3.10.11，GitHub Release 最新 AAR 是 3.10.6。

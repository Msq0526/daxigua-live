# 正式签名密钥目录

一键部署开箱即用：**第一次构建时如果这里没有签名，会自动生成并持久化一把正式签名密钥**，不需要手工上传。

- `signing/keystore.properties`：签名配置（不提交）
- `signing/dxg-release.jks`：自动生成或你提供的正式签名密钥（不提交）

如果已有正式签名（例如从旧服务器迁移，或希望多台机器共用同一 App 身份），把自己的签名放进来即可覆盖自动生成。`keystore.properties` 示例（`storeFile` 可以写相对本目录的文件名，也可以写绝对路径）：

```properties
storeFile=dxg-release.jks
storePassword=你的 keystore 密码
keyAlias=你的 key alias
keyPassword=你的 key 密码
```

## 部署

- Docker：`signing/` 挂载到 APK 构建容器的 `/signing`（可写），首次构建自动生成。
- 裸机：构建脚本直接读取/写入项目的 `signing/`。
- 已有签名：把密钥和 `keystore.properties` 放到服务器项目的 `signing/` 目录即可。
- `deploy.sh docker` 和裸机构建脚本都会自动使用。

相关环境变量（可选，优先级高于 `keystore.properties`）：

```text
NATIVE_RELEASE_STORE_FILE
NATIVE_RELEASE_STORE_PASSWORD
NATIVE_RELEASE_KEY_ALIAS
NATIVE_RELEASE_KEY_PASSWORD
```

## 注意

- 密钥和密码绝不提交 Git，也不进 Docker 镜像。
- **请把 `signing/` 纳入备份**；丢失后无法继续更新同一包名的 App，换机器部署也会生成新签名。
- 换签名后旧版本无法直接覆盖安装，用户需要卸载旧版再装新版。
- 当前包名是 `cn.starlive.app`，一键部署生成的 APK 名为 `dxg_v<versionName>.apk`。
- 本地开发使用的 `native-android/keystore.properties` 同样会被忽略，也会被构建脚本识别。

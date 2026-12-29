# 正式签名密钥目录

一键部署会从这里读取 Android 正式签名配置：

- `signing/keystore.properties`：签名配置（不提交）
- `signing/` 下任意 `.jks` / `.keystore` 文件：正式签名密钥（不提交）

`keystore.properties` 示例（`storeFile` 可以写相对本目录的文件名，也可以写绝对路径）：

```properties
storeFile=dxg-release.jks
storePassword=你的 keystore 密码
keyAlias=你的 key alias
keyPassword=你的 key 密码
```

## 部署

把密钥和 `keystore.properties` 放到服务器项目的 `signing/` 目录即可，Docker 会只读挂载到 APK 构建容器的 `/signing`；裸机部署直接读取这个目录。`deploy.sh docker` 和裸机构建脚本都会自动使用。

相关环境变量（可选，优先级高于 `keystore.properties`）：

```text
NATIVE_RELEASE_STORE_FILE
NATIVE_RELEASE_STORE_PASSWORD
NATIVE_RELEASE_KEY_ALIAS
NATIVE_RELEASE_KEY_PASSWORD
```

## 注意

- 密钥和密码绝不提交 Git，也不进 Docker 镜像。
- 请离线备份 keystore 和密码；丢失后无法继续更新同一包名的 App。
- 换签名后旧版本无法直接覆盖安装，用户需要卸载旧版再装新版。
- 当前包名是 `cn.starlive.app`，一键部署生成的 APK 名为 `dxg_v<versionName>.apk`。
- 本地开发使用的 `native-android/keystore.properties` 同样会被忽略，也会被构建脚本识别。

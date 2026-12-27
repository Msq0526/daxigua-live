#!/usr/bin/env bash
# 重新应用 Android 构建所需的本机补丁（npm install / expo prebuild --clean 之后必须跑一次）
# 用法：bash scripts/android-fix.sh
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> 1/4 修正 node_modules 里的 NDK 版本（默认 27.1 下载卡住，改用本机已装 28.2）"
TOML="node_modules/react-native/gradle/libs.versions.toml"
if [ -f "$TOML" ]; then
  python3 - "$TOML" <<'PY'
import sys, re
p = sys.argv[1]
s = open(p, encoding="utf-8").read()
s2 = re.sub(r'ndkVersion\s*=\s*"[^"]+"', 'ndkVersion = "28.2.13676358"', s)
if s2 != s:
    open(p, "w", encoding="utf-8").write(s2)
    print("   NDK 版本已改为 28.2.13676358")
else:
    print("   NDK 版本已是目标值")
PY
else
  echo "   跳过：找不到 $TOML（先 npm install）"
fi

echo "==> 2/4 禁用 RN 插件里会自动联网拉取工具链的 foojay 插件"
SETTINGS="node_modules/@react-native/gradle-plugin/settings.gradle.kts"
if [ -f "$SETTINGS" ]; then
  python3 - "$SETTINGS" <<'PY'
import sys
p = sys.argv[1]
s = open(p, encoding="utf-8").read()
needle = 'plugins { id("org.gradle.toolchains.foojay-resolver-convention").version("1.0.0") }'
if needle in s:
    s = s.replace(needle, '// ' + needle + '  // 本机已装 JDK17，禁用自动下载')
    open(p, "w", encoding="utf-8").write(s)
    print("   foojay 插件已注释")
else:
    print("   foojay 插件已是注释/已移除")
PY
fi

echo "==> 3/4 给生成的 android 工程加阿里云镜像（原生工程不存在则跳过，先跑 expo prebuild）"
if [ -d android ]; then
  python3 - <<'PY'
import os
MIRRORS = """    maven { url 'https://maven.aliyun.com/repository/google' }
    maven { url 'https://maven.aliyun.com/repository/public' }
    maven { url 'https://maven.aliyun.com/repository/gradle-plugin' }
"""
def patch(path, anchors):
    if not os.path.exists(path):
        return
    s = open(path, encoding="utf-8").read()
    if "maven.aliyun.com" in s:
        print(f"   {path} 已有镜像")
        return
    for a in anchors:
        if a in s:
            s = s.replace(a, a.replace("repositories {\n", "repositories {\n" + MIRRORS, 1), 1)
    open(path, "w", encoding="utf-8").write(s)
    print(f"   {path} 已插入镜像")

patch("android/build.gradle", [
    "  repositories {\n    google()\n    mavenCentral()\n  }",
    "  repositories {\n    google()\n    mavenCentral()\n    maven { url 'https://www.jitpack.io' }\n  }",
])
patch("android/settings.gradle", ["pluginManagement {\n  " + "repositories {\n"])

gp = "android/gradle.properties"
if os.path.exists(gp):
    import re
    s = open(gp, encoding="utf-8").read()
    add = []
    if "android.ndkVersion" not in s:
        add.append("android.ndkVersion=28.2.13676358")
    # 只编真机 arm64（模板默认四个架构全编）：x86_64 模拟器装不上这个包，要在模拟器上调试得手动改回 arm64-v8a,x86_64
    # 按整行匹配，不能用「文件里包含 reactNativeArchitectures=arm64-v8a」来判断：旧值 arm64-v8a,x86_64 也包含这个子串
    if re.search(r"^[ \t]*reactNativeArchitectures[ \t]*=[ \t]*arm64-v8a[ \t]*$", s, re.M):
        arch_note = "已是只编 arm64-v8a"
    elif re.search(r"^[ \t]*reactNativeArchitectures[ \t]*=", s, re.M):
        s = re.sub(r"^[ \t]*reactNativeArchitectures[ \t]*=.*$", "reactNativeArchitectures=arm64-v8a", s, flags=re.M)
        arch_note = "已改成只编 arm64-v8a"
    else:
        add.append("reactNativeArchitectures=arm64-v8a")
        arch_note = "已加上只编 arm64-v8a"
    # 开启 R8 混淆/资源压缩（app.json 的 expo-build-properties 里也开了一份，这里兜底 prebuild --clean 之后的旧模板）
    # react-native-webrtc 155.0.1 的 consumer 规则缺 -dontwarn org.webrtc.**，Jitsi webrtc jar 里
    # 缺失 Dav1dDecoder$Natives 会让 R8 失败；app.json 的 extraProguardRules 已补上
    # -dontwarn org.webrtc.Dav1dDecoder$Natives（155.0.2 起官方规则自带）。
    if re.search(r"android\.enableMinifyInReleaseBuilds=", s):
        s = re.sub(r"android\.enableMinifyInReleaseBuilds=.*", "android.enableMinifyInReleaseBuilds=true", s)
    else:
        add.append("android.enableMinifyInReleaseBuilds=true")
    if add:
        s = s.rstrip() + "\n" + "\n".join(add) + "\n"
    open(gp, "w", encoding="utf-8").write(s)
    print(f"   gradle.properties 已设置 ndkVersion / {arch_note}（x86_64 模拟器装不上这个包）")
PY
else
  echo "   跳过：android/ 不存在，先跑 npx expo prebuild --platform android"
fi

echo "==> 4/4 检查 Gradle wrapper 分发包"
if [ -d android ] && ! grep -q "wrapper-zips" android/gradle/wrapper/gradle-wrapper.properties 2>/dev/null; then
  echo "   提示：若 gradlew 下载 Gradle 失败，可把 gradle-9.4.1-bin.zip 放到 ~/.gradle/wrapper-zips/"
  echo "         并把 distributionUrl 指向 file:///Users/\$USER/.gradle/wrapper-zips/gradle-9.4.1-bin.zip"
fi

echo "完成。构建命令："
echo "  export JAVA_HOME=\$(/usr/libexec/java_home -v 17) ANDROID_HOME=\$HOME/Library/Android/sdk"
echo "  cd android && ./gradlew assembleRelease --no-daemon -x lint -x :expo:generateReleaseLintModel"

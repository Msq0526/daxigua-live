# ============================================================
# Suancaihu/大西瓜 — Android APK build script (auto-prepare toolchain)
#
# Usage (project root, PowerShell):
#   powershell -ExecutionPolicy Bypass -File mobile\scripts\build-apk.ps1
#
# What it does (idempotent, skips what already exists):
#   1. Ensure JDK 17  (auto-download from Tsinghua mirror if missing)
#   2. Ensure Android SDK (commandlinetools + sdkmanager install:
#      platform-tools / build-tools / platforms) — auto-accept licenses
#   3. Write local.properties + gradle.properties (toolchain paths)
#   4. expo prebuild --platform android --clean  + android-fix.sh patch
#   5. gradle assembleRelease (proxy-aware via GRADLE_OPTS)
#   6. Copy APK to apps/web/public/downloads/dxg_v{version}.apk
#      -> the web "/app" download page picks it up automatically
#
# Env overrides:
#   PROXY_HOST=127.0.0.1 PROXY_PORT=7897   (proxy for large downloads; empty = direct)
#   APP_VERSION override (defaults from mobile\app.json)
# ============================================================

# 注意：Windows PowerShell 5.1 在 Stop 模式下会把原生命令写到 stderr 的正常输出
# （java -version / npm / gradle 的进度信息）当成终止性错误，这里用 Continue，
# 成败以最后一步「APK 是否生成」为准。
$ErrorActionPreference = "Continue"
$ProjectDir = (Resolve-Path "$PSScriptRoot\..\..").Path
$MobileDir = Join-Path $ProjectDir "mobile"
$CacheDir = "E:\cache"   # large toolchain cache root (portable, outside git)
$ProxyHost = if ($env:PROXY_HOST) { $env:PROXY_HOST } else { "" }
$ProxyPort = if ($env:PROXY_PORT) { $env:PROXY_PORT } else { "7897" }
$ProxyArg = if ($ProxyHost) { @{ http_proxy = "http://${ProxyHost}:${ProxyPort}"; https_proxy = "http://${ProxyHost}:${ProxyPort}" } } else { @{} }

Write-Host "== 0. Version ==" -ForegroundColor Cyan
# Windows PowerShell 5.1 默认按系统 ANSI(GBK) 读无 BOM 文件，中文 JSON 会被读坏——显式指定 UTF-8
$appJson = Get-Content (Join-Path $MobileDir "app.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$AppVersion = if ($env:APP_VERSION) { $env:APP_VERSION } else { $appJson.expo.version }
$ApkName = "dxg_v${AppVersion}.apk"
Write-Host "   app version: $AppVersion  -> apk: $ApkName"

Write-Host "== 1. JDK 17 ==" -ForegroundColor Cyan
$JdkDir = Join-Path $CacheDir "Java\jdk-17.0.21+9"
if (-not (Test-Path (Join-Path $JdkDir "bin\java.exe"))) {
  $zip = Join-Path $CacheDir "Java\jdk17.zip"
  New-Item -ItemType Directory -Force -Path "$CacheDir\Java" | Out-Null
  $mirror = "https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/windows/OpenJDK17U-jdk_x64_windows_hotspot_17.0.21_9.zip"
  Write-Host "   downloading Temurin 17 (Tsinghua mirror)..."
  Invoke-WebRequest -Uri $mirror -OutFile $zip -MaximumRedirection 5
  Expand-Archive -Path $zip -DestinationPath "$CacheDir\Java" -Force
}
$env:JAVA_HOME = $JdkDir
Write-Host "   JAVA_HOME=$env:JAVA_HOME"
& (Join-Path $JdkDir "bin\java.exe") -version 2>&1 | Select-Object -First 1

Write-Host "== 2. Android SDK ==" -ForegroundColor Cyan
$SdkDir = Join-Path $CacheDir "Android\SDK"
$env:ANDROID_HOME = $SdkDir
if (-not (Test-Path (Join-Path $SdkDir "platform-tools\adb.exe"))) {
  New-Item -ItemType Directory -Force -Path "$SdkDir\cmdline-tools" | Out-Null
  $cltZip = Join-Path $CacheDir "Android\cmdline-tools.zip"
  $cltUrl = "https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip"
  Write-Host "   downloading commandlinetools..."
  Invoke-WebRequest -Uri $cltUrl -OutFile $cltZip
  Expand-Archive -Path $cltZip -DestinationPath "$SdkDir\cmdline-tools" -Force
  Move-Item (Join-Path $SdkDir "cmdline-tools\cmdline-tools") (Join-Path $SdkDir "cmdline-tools\latest") -Force -ErrorAction SilentlyContinue
}
$SdkManager = Join-Path $SdkDir "cmdline-tools\latest\bin\sdkmanager.bat"
if (-not (Test-Path (Join-Path $SdkDir "platforms\android-36"))) {
  Write-Host "   sdkmanager installing components (auto-accept licenses)..."
  $yes = 'y'
  $yes * 10 | & $SdkManager "--licenses" 2>&1 | Out-Null
  & $SdkManager "platform-tools" "platforms;android-36" "build-tools;36.0.0" 2>&1 | Select-Object -Last 3
}
Write-Host "   SDK=$SdkDir"

Write-Host "== 3. npm deps (mobile) ==" -ForegroundColor Cyan
Push-Location $MobileDir
npm install 2>&1 | Select-Object -Last 1
Pop-Location

Write-Host "== 4. local.properties + gradle.properties ==" -ForegroundColor Cyan
$sdkProp = $SdkDir.Replace("\", "\\")
Set-Content -Path (Join-Path $MobileDir "android\local.properties") -Value "sdk.dir=$sdkProp" -Encoding ASCII
$gradleProps = Join-Path $MobileDir "android\gradle.properties"
$gp = Get-Content $gradleProps -Raw -Encoding UTF8
if ($gp -notmatch "installations.paths") {
  Add-Content $gradleProps "`norg.gradle.java.installations.paths=$($JdkDir.Replace("\", "\\"))"
  Add-Content $gradleProps "org.gradle.java.installations.auto-download=false"
}
Write-Host "   local.properties + toolchain paths written"

Write-Host "== 5. expo prebuild + fix ==" -ForegroundColor Cyan
Push-Location $MobileDir
npx expo prebuild --platform android --clean 2>&1 | Select-Object -Last 2
bash scripts/android-fix.sh 2>&1 | Select-Object -Last 2
Pop-Location
# prebuild --clean 重新生成 android/，local.properties/toolchain 路径需要重写
$sdkProp = $SdkDir.Replace("\", "\\")
Set-Content -Path (Join-Path $MobileDir "android\local.properties") -Value "sdk.dir=$sdkProp" -Encoding ASCII
$gp = Get-Content $gradleProps -Raw -Encoding UTF8
if ($gp -notmatch "installations.paths") {
  Add-Content $gradleProps "`norg.gradle.java.installations.paths=$($JdkDir.Replace("\", "\\"))"
  Add-Content $gradleProps "org.gradle.java.installations.auto-download=false"
}

# 地址拼接检查：服务器地址带端口时流地址曾被拼成非法地址（真机才暴露），构建前先拦一道
Set-Location $MobileDir
node scripts/check-config-urls.js
if ($LASTEXITCODE -ne 0) { Write-Host "!! config-urls 检查未通过（见上方 FAIL 行），中止构建" -ForegroundColor Red; exit 1 }
Set-Location $ProjectDir
Write-Host "== 6. gradle assembleRelease ==" -ForegroundColor Cyan
Push-Location (Join-Path $MobileDir "android")
$env:GRADLE_OPTS = if ($ProxyHost) { "-Dhttp.proxyHost=$ProxyHost -Dhttp.proxyPort=$ProxyPort -Dhttps.proxyHost=$ProxyHost -Dhttps.proxyPort=$ProxyPort" } else { "" }
& (Join-Path $MobileDir "android\gradlew.bat") assembleRelease --no-daemon -x lint -x ":expo:generateReleaseLintModel" 2>&1 | Select-Object -Last 4
Pop-Location

$ApkBuilt = Join-Path $MobileDir "android\app\build\outputs\apk\release\app-release.apk"
if (-not (Test-Path $ApkBuilt)) { Write-Host "❌ APK not produced" -ForegroundColor Red; exit 1 }

Write-Host "== 7. Publish to web /app download page ==" -ForegroundColor Cyan
$DownloadsDir = Join-Path $ProjectDir "apps\web\public\downloads"
New-Item -ItemType Directory -Force -Path $DownloadsDir | Out-Null
Copy-Item $ApkBuilt (Join-Path $DownloadsDir $ApkName) -Force
$sizeMb = [math]::Round((Get-Item (Join-Path $DownloadsDir $ApkName)).Length / 1MB, 1)
Write-Host ""
Write-Host "DONE - APK published to web download page" -ForegroundColor Green
Write-Host "   $DownloadsDir\$ApkName ($sizeMb MB)"
Write-Host "   手机浏览器访问 http://你的域名/app 下载安装；测试机可用 adb install"
Write-Host "   （APK 不进 git；部署服务器时随 downloads 目录同步或 scp 上传）"

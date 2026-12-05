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
#   TOOLCHAIN_CACHE  where JDK / Android SDK are cached (default: E:\cache if it exists, else <project>\.toolchain)
#   APP_SITE_URL     full site address (https://live.example.com) baked into the App as its default server
# ============================================================

# 注意：Windows PowerShell 5.1 在 Stop 模式下会把原生命令写到 stderr 的正常输出
# （java -version / npm / gradle 的进度信息）当成终止性错误，这里用 Continue，
# 成败以最后一步「APK 是否生成」为准。
$ErrorActionPreference = "Continue"
$ProjectDir = (Resolve-Path "$PSScriptRoot\..\..").Path
$MobileDir = Join-Path $ProjectDir "mobile"
# 编译环境缓存：没给 TOOLCHAIN_CACHE 时沿用 E:\cache（已有的机器行为不变），没有 E 盘就放项目内的 .toolchain
$CacheDir = if ($env:TOOLCHAIN_CACHE) { $env:TOOLCHAIN_CACHE } elseif (Test-Path "E:\cache") { "E:\cache" } else { Join-Path $ProjectDir ".toolchain" }
$OutputDir = if ($env:APK_OUTPUT_DIR) { $env:APK_OUTPUT_DIR } else { Join-Path $ProjectDir "apps\web\public\downloads" }
$ProxyHost = if ($env:PROXY_HOST) { $env:PROXY_HOST } else { "" }
$ProxyPort = if ($env:PROXY_PORT) { $env:PROXY_PORT } else { "7897" }
$ProxyArg = if ($ProxyHost) { @{ http_proxy = "http://${ProxyHost}:${ProxyPort}"; https_proxy = "http://${ProxyHost}:${ProxyPort}" } } else { @{} }

Write-Host "== 0. Version ==" -ForegroundColor Cyan
# Windows PowerShell 5.1 默认按系统 ANSI(GBK) 读无 BOM 文件，中文 JSON 会被读坏——显式指定 UTF-8
$appJson = Get-Content (Join-Path $MobileDir "app.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$AppVersion = if ($env:APP_VERSION) { $env:APP_VERSION } else { $appJson.expo.version }
$ApkName = "dxg_v${AppVersion}.apk"
Write-Host "   app version: $AppVersion  -> apk: $ApkName"

function Find-JdkDir($jdkRoot) {
  Get-ChildItem -Path $jdkRoot -Directory -Filter "jdk-17*" -ErrorAction SilentlyContinue |
    Where-Object { Test-Path (Join-Path $_.FullName "bin\java.exe") } |
    Select-Object -First 1 -ExpandProperty FullName
}
function Set-GradleToolchainProps($gradleProps, $jdk) {
  # 先删掉旧的本机 JDK 路径（仓库里带着一台机器的路径），再写当前环境的；Gradle 不自己去下载别的 JDK
  $lines = @()
  if (Test-Path $gradleProps) {
    $lines = @(Get-Content $gradleProps -Encoding UTF8 | Where-Object { $_ -notmatch '^org\.gradle\.java\.installations\.(paths|auto-download)=' })
  }
  $escaped = $jdk.Replace("\", "\\")
  $all = $lines + @("", "org.gradle.java.installations.paths=$escaped", "org.gradle.java.installations.auto-download=false")
  # 无 BOM 的 UTF-8：带 BOM 的话首行会多一个字符，Gradle 读属性文件会把它当成 key 的一部分
  [System.IO.File]::WriteAllLines($gradleProps, [string[]]$all, (New-Object System.Text.UTF8Encoding($false)))
}
function Set-BuiltInSiteUrl($configTs) {
  if (-not $env:APP_SITE_URL) { return }
  if ($env:APP_SITE_URL -notmatch '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$') {
    Write-Host "!! APP_SITE_URL 格式不对：$env:APP_SITE_URL（应形如 https://live.example.com，不带路径）" -ForegroundColor Red
    exit 1
  }
  $text = [System.IO.File]::ReadAllText($configTs)
  $text = [regex]::Replace($text, '(?m)^const MANUAL_HOST = .*$', 'const MANUAL_HOST = "' + $env:APP_SITE_URL.TrimEnd('/') + '";')
  # 无 BOM 的 UTF-8：Metro / tsc 读的就是这种，加 BOM 会让源码文件多一个看不见的首字符
  [System.IO.File]::WriteAllText($configTs, $text, (New-Object System.Text.UTF8Encoding($false)))
}

Write-Host "== 1. JDK 17 ==" -ForegroundColor Cyan
$JdkRoot = Join-Path $CacheDir "Java"
$JdkDir = Find-JdkDir $JdkRoot
if (-not $JdkDir) {
  New-Item -ItemType Directory -Force -Path $JdkRoot | Out-Null
  $zip = Join-Path $JdkRoot "jdk17.zip"
  $mirrorBase = "https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/windows"
  $jdkUrl = ""
  # 1) 清华镜像目录页取「当前最新」的文件名——镜像只保留最新补丁版，写死版本号过一阵就会 404
  try {
    $html = (Invoke-WebRequest -Uri "$mirrorBase/" -UseBasicParsing -TimeoutSec 30).Content
    $names = [regex]::Matches($html, 'OpenJDK17U-jdk_x64_windows_hotspot_[0-9][0-9A-Za-z._]*\.zip') | ForEach-Object { $_.Value } | Sort-Object -Unique
    # 按文件名里的各个数字逐段比较（17.0.21.1_2 这种五段版本号 [version] 转不了；每段左补零后拼成一个可比较的字符串）
    $latest = $names | Sort-Object { (($_ -replace '[^0-9]', ' ') -split ' ' | Where-Object { $_ } | ForEach-Object { $_.PadLeft(8, '0') }) -join '' } | Select-Object -Last 1
    if ($latest) { $jdkUrl = "$mirrorBase/$latest" }
  } catch { $jdkUrl = "" }
  # 2) 目录页取不到：走 Adoptium 官方 API 的「最新 17」跳转（落到 GitHub Releases）
  if (-not $jdkUrl) { $jdkUrl = "https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse" }
  Write-Host "   downloading Temurin 17: $jdkUrl"
  Invoke-WebRequest -Uri $jdkUrl -OutFile $zip -MaximumRedirection 5
  Expand-Archive -Path $zip -DestinationPath $JdkRoot -Force
  Remove-Item $zip -Force -ErrorAction SilentlyContinue
  $JdkDir = Find-JdkDir $JdkRoot
  if (-not $JdkDir) { Write-Host "!! JDK 解压后找不到 bin\java.exe（$JdkRoot）" -ForegroundColor Red; exit 1 }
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
New-Item -ItemType Directory -Force -Path (Join-Path $MobileDir "android") | Out-Null
Set-Content -Path (Join-Path $MobileDir "android\local.properties") -Value "sdk.dir=$sdkProp" -Encoding ASCII
$gradleProps = Join-Path $MobileDir "android\gradle.properties"
Set-GradleToolchainProps $gradleProps $JdkDir
# 站点的完整访问地址写进 App 默认配置（可选，APP_SITE_URL；用户仍可在 App 内「服务器设置」改）
$configTs = Join-Path $MobileDir "src\config.ts"
Set-BuiltInSiteUrl $configTs
Write-Host "   local.properties + toolchain paths written"

Write-Host "== 5. expo prebuild + fix ==" -ForegroundColor Cyan
Push-Location $MobileDir
npx expo prebuild --platform android --clean 2>&1 | Select-Object -Last 2
bash scripts/android-fix.sh 2>&1 | Select-Object -Last 2
Pop-Location
# prebuild --clean 重新生成 android/，local.properties / toolchain 路径 / 站点地址需要重写
Set-Content -Path (Join-Path $MobileDir "android\local.properties") -Value "sdk.dir=$sdkProp" -Encoding ASCII
Set-GradleToolchainProps $gradleProps $JdkDir
Set-BuiltInSiteUrl $configTs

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
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
Copy-Item $ApkBuilt (Join-Path $OutputDir $ApkName) -Force
$sizeMb = [math]::Round((Get-Item (Join-Path $OutputDir $ApkName)).Length / 1MB, 1)
# 前端已经构建过：再放一份到产物目录，本地正在跑的站点立刻就能下载，不用重新 pnpm build
$webDistDownloads = Join-Path $ProjectDir "apps\web\dist\downloads"
if ((Test-Path (Join-Path $ProjectDir "apps\web\dist\index.html")) -and ($OutputDir -ne $webDistDownloads)) {
  New-Item -ItemType Directory -Force -Path $webDistDownloads | Out-Null
  Copy-Item $ApkBuilt (Join-Path $webDistDownloads $ApkName) -Force
}
Write-Host ""
Write-Host "DONE - APK published to web download page" -ForegroundColor Green
Write-Host "   $OutputDir\$ApkName ($sizeMb MB)"
if ($env:APP_SITE_URL) { Write-Host "   App 默认服务器地址：$($env:APP_SITE_URL.TrimEnd('/'))" }
Write-Host "   手机浏览器访问 http://你的域名/app 下载安装；测试机可用 adb install"
Write-Host "   （APK 不进 git；服务器由 app-autosync 自动构建，或把这个文件 scp 到服务器的 apps/web/public/downloads/）"

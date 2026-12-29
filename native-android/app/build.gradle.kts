import java.util.Properties
import org.gradle.api.GradleException
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

val appId = providers.gradleProperty("appId").orElse("cn.starlive.app").get()

val appVersionProperties = Properties().apply {
    val file = rootProject.file("version.properties")
    if (file.isFile) file.inputStream().use { load(it) }
}
val appVersionName = appVersionProperties.getProperty("versionName")?.trim().orEmpty().ifBlank { "2.0.0" }
val appVersionCode = appVersionProperties.getProperty("versionCode")?.trim()?.toIntOrNull() ?: 15

// 正式签名从本地 native-android/keystore.properties 或环境变量读取；
// 密钥和密码不进入仓库。没有配置时 release 构建直接失败，绝不回退 debug 签名。
val localSigningProperties = Properties().apply {
    val file = rootProject.file("keystore.properties")
    if (file.isFile) file.inputStream().use { load(it) }
}

fun signingValue(propertyName: String, envName: String): String =
    (System.getenv(envName) ?: localSigningProperties.getProperty(propertyName) ?: "").trim()

val releaseStoreFile = signingValue("storeFile", "NATIVE_RELEASE_STORE_FILE")
val releaseStorePassword = signingValue("storePassword", "NATIVE_RELEASE_STORE_PASSWORD")
val releaseKeyAlias = signingValue("keyAlias", "NATIVE_RELEASE_KEY_ALIAS")
val releaseKeyPassword = signingValue("keyPassword", "NATIVE_RELEASE_KEY_PASSWORD")
val hasReleaseSigning = listOf(
    releaseStoreFile,
    releaseStorePassword,
    releaseKeyAlias,
    releaseKeyPassword,
).all { it.isNotBlank() }

if (gradle.startParameter.taskNames.any { it.contains("Release", ignoreCase = true) } && !hasReleaseSigning) {
    throw GradleException(
        "缺少正式签名配置：请创建 native-android/keystore.properties，" +
            "或设置 NATIVE_RELEASE_STORE_FILE / NATIVE_RELEASE_STORE_PASSWORD / " +
            "NATIVE_RELEASE_KEY_ALIAS / NATIVE_RELEASE_KEY_PASSWORD。",
    )
}

android {
    namespace = "cn.starlive.nativeapp"
    compileSdk = 37

    defaultConfig {
        applicationId = appId
        minSdk = 24
        targetSdk = 37
        versionCode = appVersionCode
        versionName = appVersionName
        val defaultServer = providers.gradleProperty("serverUrl").orElse("").get()
            .replace("\\", "\\\\").replace("\"", "\\\"")
        buildConfigField("String", "DEFAULT_SERVER_URL", "\"$defaultServer\"")
        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = rootProject.file(releaseStoreFile)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    androidResources {
        noCompress += listOf("task", "tflite", "onnx")
        // 首版只用 Bebebus 的人脸美颜/妆效/LUT：手势、姿态、背景、头发模型不打包。
        ignoreAssetsPattern = listOf(
            "!.svn", "!.git", "!.ds_store", "!*.scc", ".*", "<dir>_*",
            "!CVS", "!thumbs.db", "!picasa.ini", "!*~",
            "!hand_landmarker.task",
            "!pose_landmarker_lite.task",
            "!modnet_mobilenetv2_int8.onnx",
            "!hair_segmenter.tflite",
            "!selfie_segmenter.tflite",
            "!selfie_multiclass_256x256_int8.onnx",
        ).joinToString(":")
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
        jniLibs {
            // 首版不启用头发/背景/遮挡解析器，不打包 ONNX 原生运行时。
            // Bebebus 的 multiclass worker 会在推理失败时自动降级，妆效仍有 C++ 回退。
            excludes += "**/libonnxruntime*.so"
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.12.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.activity:activity-compose:1.13.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.11.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.11.1")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("androidx.security:security-crypto:1.1.0")

    implementation("androidx.media3:media3-exoplayer:1.11.2")
    implementation("androidx.media3:media3-exoplayer-hls:1.11.2")
    implementation("androidx.media3:media3-ui:1.11.2")

    implementation("io.socket:socket.io-client:2.1.2") {
        exclude(group = "org.json", module = "json")
    }

    implementation("org.jitsi:webrtc:155.0.1")

    // Bebebus Live Beauty SDK（当前只使用人脸美颜/妆效/滤镜；版本对应 GitHub Release v3.10.6）
    implementation(files("libs/live-beauty-3.10.6.aar"))
    implementation("com.google.mediapipe:tasks-vision:0.10.35")
    implementation("com.microsoft.onnxruntime:onnxruntime-android:1.32.0")
    implementation("com.google.zxing:core:3.5.3")

    debugImplementation("androidx.compose.ui:ui-tooling")
}

const { withAppBuildGradle, withMainApplication } = require("@expo/config-plugins");

/**
 * 把自研美颜原生源码和 ML Kit 人脸检测接进 Expo prebuild 生成的 Android 工程。
 *
 * 原生源码放在 mobile/native-beauty（Git 跟踪），不放进被 .gitignore 忽略的 android/，
 * 所以 expo prebuild --clean 之后不会丢；任何新机器也能重建。
 * - app/build.gradle：加源码目录 + ML Kit face-detection + RNW 工程依赖
 * - MainApplication.kt：注册 BeautyPackage，暴露 NativeModules.Beauty
 */
function withStarliveBeauty(config) {
  config = withAppBuildGradle(config, (cfg) => {
    const sourceDir = "../../native-beauty/src/main/java";
    const marker = "// starlive-beauty-native";
    if (!cfg.modResults.contents.includes(marker)) {
      cfg.modResults.contents += `

${marker}
android {
    sourceSets {
        main {
            java.srcDirs += ["${sourceDir}"]
        }
    }
}
dependencies {
    implementation("com.google.mlkit:face-detection:16.1.7")
    implementation(project(":react-native-webrtc"))
}
`;
    }
    return cfg;
  });

  config = withMainApplication(config, (cfg) => {
    let contents = cfg.modResults.contents;
    if (!contents.includes("import com.starlive.beauty.BeautyPackage")) {
      contents = contents.replace(
        /(import com\.facebook\.react\.ReactPackage\r?\n)/,
        "$1import com.starlive.beauty.BeautyPackage\n",
      );
    }
    if (!contents.includes("BeautyPackage()")) {
      contents = contents.replace(
        /(PackageList\(this\)\.packages\.apply\s*\{)/,
        "$1\n          add(BeautyPackage())",
      );
    }
    cfg.modResults.contents = contents;
    return cfg;
  });

  return config;
}

module.exports = withStarliveBeauty;

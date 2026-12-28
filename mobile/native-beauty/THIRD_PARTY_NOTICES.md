# Third-party notices

The Android beauty implementation in this directory includes source adapted from
`react-native-webrtc-face-detection` (MIT):

- `BilateralSmoother.java`
- `SkinMaskBuilder.java`
- `ImageAdjustmentProcessor.java`
- `FaceResultCache.java`

Original project: https://github.com/arfuhad/react-native-webrtc-face-detection

The face tracking/runtime dependency is Google ML Kit Face Detection, used through
the `com.google.mlkit:face-detection` Gradle artifact. ML Kit is provided by Google
under the Google APIs Terms of Service and is not redistributed as source here.

`react-native-webrtc` (MIT) is a peer dependency and supplies the
`VideoFrameProcessor` / `ProcessorProvider` integration points.

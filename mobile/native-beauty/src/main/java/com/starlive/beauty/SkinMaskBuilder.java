package com.starlive.beauty;

/**
 * Builds a single-channel 8-bit skin mask for use by {@link ImageAdjustmentProcessor}.
 *
 * Mask values: 0 = keep source, 255 = fully smoothed, intermediate = blended.
 * The builder only touches pixels inside {@code bbox} expanded by {@code featherPx};
 * callers are responsible for pre-zeroing the rest of the buffer.
 *
 * Mirrors the iOS implementation ({@code SkinMaskBuilder.m}): inset bbox by
 * ~10%, draw feathered ellipse, punch soft holes around eyes and mouth.
 */
public final class SkinMaskBuilder {

    private SkinMaskBuilder() {
    }

    /**
     * Writes 0..255 mask values clamped to (bbox + featherPx). Pre-zeros
     * the bbox+feather rect before writing — callers do not need to pre-zero
     * the whole buffer, only the regions outside this rect.
     *
     * @param dst          Mask buffer, length >= width*height bytes, row-major.
     * @param width        Frame width in pixels.
     * @param height       Frame height in pixels.
     * @param face         Face result in source-pixel coords. Must be valid.
     * @param featherPx    Outer falloff distance in pixels.
     * @param eyeProtect   If true, punch soft holes at left/right eye landmarks.
     * @param mouthProtect If true, punch a soft hole at the mouth center.
     */
    public static void buildMask(byte[] dst, int width, int height,
                                 FaceResultCache.FaceResult face,
                                 int featherPx, boolean eyeProtect, boolean mouthProtect) {
        if (dst == null || width <= 0 || height <= 0 || face == null || !face.valid) {
            return;
        }

        // Inset bbox by ~10% on each side — avoids hair at the top and jawline
        // at the bottom while still covering the majority of skin.
        float insetX = face.bboxW * 0.10f;
        float insetY = face.bboxH * 0.10f;

        float ellipseCx = face.bboxX + face.bboxW * 0.5f;
        float ellipseCy = face.bboxY + face.bboxH * 0.5f;
        float ellipseRx = face.bboxW * 0.5f - insetX;
        float ellipseRy = face.bboxH * 0.5f - insetY;

        if (ellipseRx <= 1.0f || ellipseRy <= 1.0f) {
            return;
        }

        if (featherPx < 0) {
            featherPx = 0;
        }

        // Work rect: bbox expanded by featherPx, clipped to frame.
        int x0 = clampi((int) Math.floor(face.bboxX - featherPx), 0, width);
        int y0 = clampi((int) Math.floor(face.bboxY - featherPx), 0, height);
        int x1 = clampi((int) Math.ceil(face.bboxX + face.bboxW + featherPx), 0, width);
        int y1 = clampi((int) Math.ceil(face.bboxY + face.bboxH + featherPx), 0, height);

        if (x1 <= x0 || y1 <= y0) {
            return;
        }

        // Pre-zero the work rect (callers may have leftover mask data from
        // previous frames in this region). Rows outside the rect are assumed
        // already zero.
        for (int y = y0; y < y1; y++) {
            int rowOffset = y * width;
            for (int x = x0; x < x1; x++) {
                dst[rowOffset + x] = 0;
            }
        }

        // Feather band expressed in normalized-distance units. Using the larger
        // of the two radii keeps the band roughly `featherPx` pixels wide.
        float refR = Math.max(ellipseRx, ellipseRy);
        float featherNorm = (featherPx > 0 && refR > 0.0f) ? ((float) featherPx / refR) : 0.0f;
        // Start fading from 75% of the radius. The old mask was full strength
        // right up to the ellipse edge, which made whitening/smoothing look like
        // a pale film sitting on the face. Fading toward the jaw/forehead also
        // keeps the face-to-neck transition much less visible.
        float innerEdge = 0.75f;
        float outerEdge = 1.0f + featherNorm;

        // 保护区域使用真实眼睛/嘴唇轮廓的椭圆，不再用三个大圆。
        // 强美白时大圆会留下三块原色“眼圈/嘴圈”，非常像戴面具。
        Feature leftEye = null;
        Feature rightEye = null;
        Feature mouth = null;
        if (eyeProtect) {
            leftEye = eyeContourFeature(face.leftEyeContour, 0.58f, 0.72f, 2.0f);
            if (leftEye == null) {
                leftEye = pointFeature(face.leftEyeX, face.leftEyeY,
                        face.faceWidth * 0.085f, face.faceWidth * 0.055f);
            }
            rightEye = eyeContourFeature(face.rightEyeContour, 0.58f, 0.72f, 2.0f);
            if (rightEye == null) {
                rightEye = pointFeature(face.rightEyeX, face.rightEyeY,
                        face.faceWidth * 0.085f, face.faceWidth * 0.055f);
            }
        }
        if (mouthProtect) {
            if (face.lipBoxW > 0.5f && face.lipBoxH > 0.5f) {
                mouth = new Feature(
                        face.lipBoxX + face.lipBoxW * 0.5f,
                        face.lipBoxY + face.lipBoxH * 0.5f,
                        face.lipBoxW * 0.55f + 2.0f,
                        face.lipBoxH * 0.62f + 2.0f);
            } else {
                mouth = pointFeature(face.mouthX, face.mouthY,
                        face.faceWidth * 0.10f, face.faceWidth * 0.065f);
            }
        }

        float invRx = 1.0f / ellipseRx;
        float invRy = 1.0f / ellipseRy;

        for (int y = y0; y < y1; y++) {
            int rowOffset = y * width;
            float dy = ((float) y + 0.5f - ellipseCy) * invRy;
            float dySq = dy * dy;

            for (int x = x0; x < x1; x++) {
                float dx = ((float) x + 0.5f - ellipseCx) * invRx;
                float d = (float) Math.sqrt(dx * dx + dySq);

                // Outer falloff: 1.0 inside the ellipse, fading to 0 beyond.
                float coverage;
                if (d <= innerEdge) {
                    coverage = 1.0f;
                } else if (d >= outerEdge) {
                    coverage = 0.0f;
                } else {
                    coverage = 1.0f - smoothstep(innerEdge, outerEdge, d);
                }

                if (coverage <= 0.0f) {
                    continue; // buffer already zero here
                }

                float px = (float) x + 0.5f;
                float py = (float) y + 0.5f;
                if (leftEye != null) coverage *= holePassthrough(leftEye, px, py);
                if (rightEye != null) coverage *= holePassthrough(rightEye, px, py);
                if (mouth != null) coverage *= holePassthrough(mouth, px, py);

                int m = Math.round(coverage * 255.0f);
                if (m < 0) m = 0;
                if (m > 255) m = 255;
                dst[rowOffset + x] = (byte) m;
            }
        }
    }

    private static final class Feature {
        final float cx, cy, rx, ry;

        Feature(float cx, float cy, float rx, float ry) {
            this.cx = cx;
            this.cy = cy;
            this.rx = rx;
            this.ry = ry;
        }
    }

    private static Feature pointFeature(float cx, float cy, float rx, float ry) {
        if (Float.isNaN(cx) || Float.isNaN(cy) || rx < 0.5f || ry < 0.5f) {
            return null;
        }
        return new Feature(cx, cy, rx, ry);
    }

    private static Feature eyeContourFeature(float[] contour, float scaleX, float scaleY,
                                             float margin) {
        if (contour == null || contour.length < 4) {
            return null;
        }
        float minX = Float.MAX_VALUE;
        float minY = Float.MAX_VALUE;
        float maxX = -Float.MAX_VALUE;
        float maxY = -Float.MAX_VALUE;
        for (int i = 0; i + 1 < contour.length; i += 2) {
            minX = Math.min(minX, contour[i]);
            maxX = Math.max(maxX, contour[i]);
            minY = Math.min(minY, contour[i + 1]);
            maxY = Math.max(maxY, contour[i + 1]);
        }
        float w = maxX - minX;
        float h = maxY - minY;
        if (w <= 1.0f || h <= 1.0f) {
            return null;
        }
        return new Feature((minX + maxX) * 0.5f, (minY + maxY) * 0.5f,
                w * scaleX + margin, h * scaleY + margin);
    }

    /** 中心完全保护、边缘渐隐；1 = 正常处理，0 = 完全跳过。 */
    private static float holePassthrough(Feature f, float x, float y) {
        float dx = (x - f.cx) / f.rx;
        float dy = (y - f.cy) / f.ry;
        float dSq = dx * dx + dy * dy;
        if (dSq >= 1.0f) {
            return 1.0f;
        }
        float dd = (float) Math.sqrt(dSq);
        return smoothstep(0.55f, 1.0f, dd);
    }

    /** Cubic Hermite falloff, returns 0..1. */
    private static float smoothstep(float edge0, float edge1, float x) {
        if (edge1 <= edge0) {
            return x < edge0 ? 0.0f : 1.0f;
        }
        float t = (x - edge0) / (edge1 - edge0);
        if (t < 0.0f) t = 0.0f;
        if (t > 1.0f) t = 1.0f;
        return t * t * (3.0f - 2.0f * t);
    }

    private static int clampi(int v, int lo, int hi) {
        if (v < lo) return lo;
        if (v > hi) return hi;
        return v;
    }
}

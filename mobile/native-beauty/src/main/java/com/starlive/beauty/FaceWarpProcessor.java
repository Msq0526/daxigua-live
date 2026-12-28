package com.starlive.beauty;

import android.util.Log;

import org.webrtc.JavaI420Buffer;
import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoFrame;

import java.nio.ByteBuffer;

/**
 * 瘦脸 / 大眼处理器：使用 ML Kit 给出的人脸框和眼睛位置做局部反变形采样。
 * 先横向向脸中心收拢（瘦脸），再在两个眼睛周围做径向放大（大眼）。
 * 只影响脸部附近区域，其余像素原样直通。
 *
 * 首版采用平滑椭圆区域的 liquify 近似，参数可在设置里实时调整；
 * 后续若需要更精细的轮廓级变形，可基于 FaceResultCache 里的 faceContour 升级。
 */
public class FaceWarpProcessor implements com.oney.WebRTCModule.videoEffects.VideoFrameProcessor {
    private static final String TAG = "StarliveBeautyWarp";
    private static final long FACE_MAX_AGE_NANOS = 700_000_000L;

    private volatile boolean enabled = false;
    private volatile float slim = 0.0f; // 0..1
    private volatile float eye = 0.0f;  // 0..1
    private final float[] mapped = new float[2];

    public void setParams(boolean enabled, float slim, float eye) {
        this.enabled = enabled;
        this.slim = clamp01(slim);
        this.eye = clamp01(eye);
    }

    @Override
    public VideoFrame process(VideoFrame frame, SurfaceTextureHelper textureHelper) {
        if (!enabled || (slim <= 0.001f && eye <= 0.001f)) {
            return frame;
        }
        FaceResultCache.FaceResult face =
                FaceResultCache.getInstance().getIfFresh(FACE_MAX_AGE_NANOS);
        if (face == null || !face.valid || face.bboxW <= 0 || face.bboxH <= 0) {
            return frame;
        }

        VideoFrame.I420Buffer src = null;
        boolean releaseSrc = false;
        try {
            VideoFrame.Buffer buffer = frame.getBuffer();
            if (buffer instanceof VideoFrame.I420Buffer) {
                src = (VideoFrame.I420Buffer) buffer;
            } else {
                src = buffer.toI420();
                releaseSrc = true;
            }
            if (src == null) {
                return frame;
            }

            int width = src.getWidth();
            int height = src.getHeight();
            int[] bounds = computeBounds(face, width, height);
            if (bounds == null) {
                return frame;
            }
            JavaI420Buffer dst = JavaI420Buffer.allocate(width, height);
            warpY(src, dst, face, width, height, bounds);
            warpChroma(src, dst, face, width, height, false, bounds);
            warpChroma(src, dst, face, width, height, true, bounds);

            VideoFrame out = new VideoFrame(dst, frame.getRotation(), frame.getTimestampNs());
            if (releaseSrc) {
                src.release();
            }
            return out;
        } catch (Exception e) {
            Log.w(TAG, "face warp failed: " + e.getMessage());
            if (releaseSrc && src != null) {
                try {
                    src.release();
                } catch (Exception ignored) {
                }
            }
            return frame;
        }
    }

    @Override
    public void release() {
        // No long-lived resources: the face cache is owned by FaceDetectionProcessor.
    }

    private int[] computeBounds(FaceResultCache.FaceResult face, int width, int height) {
        float minX = width, minY = height, maxX = -1, maxY = -1;
        if (slim > 0.001f) {
            float cx = face.bboxX + face.bboxW * 0.5f;
            float cy = face.bboxY + face.bboxH * 0.5f;
            float rx = Math.max(1.0f, face.bboxW * 0.58f);
            float ry = Math.max(1.0f, face.bboxH * 0.58f);
            minX = Math.min(minX, cx - rx);
            maxX = Math.max(maxX, cx + rx);
            minY = Math.min(minY, cy - ry);
            maxY = Math.max(maxY, cy + ry);
        }
        if (eye > 0.001f) {
            float r = Math.max(4.0f, face.faceWidth * 0.14f);
            for (float ex : new float[]{face.leftEyeX, face.rightEyeX}) {
                if (Float.isNaN(ex)) continue;
                float ey = ex == face.leftEyeX ? face.leftEyeY : face.rightEyeY;
                minX = Math.min(minX, ex - r);
                maxX = Math.max(maxX, ex + r);
                minY = Math.min(minY, ey - r);
                maxY = Math.max(maxY, ey + r);
            }
        }
        if (maxX < minX || maxY < minY) {
            return null;
        }
        int x0 = Math.max(0, (int) Math.floor(minX) - 2);
        int y0 = Math.max(0, (int) Math.floor(minY) - 2);
        int x1 = Math.min(width, (int) Math.ceil(maxX) + 2);
        int y1 = Math.min(height, (int) Math.ceil(maxY) + 2);
        if (x1 <= x0 || y1 <= y0) {
            return null;
        }
        return new int[]{x0, y0, x1, y1};
    }

    private void warpY(VideoFrame.I420Buffer src, JavaI420Buffer dst,
                       FaceResultCache.FaceResult face, int width, int height, int[] bounds) {
        ByteBuffer srcY = src.getDataY();
        int srcStride = src.getStrideY();
        ByteBuffer dstY = dst.getDataY();
        int dstStride = dst.getStrideY();
        int x0 = bounds[0], y0 = bounds[1], x1 = bounds[2], y1 = bounds[3];

        for (int y = 0; y < height; y++) {
            if (y < y0 || y >= y1) {
                for (int x = 0; x < width; x++) {
                    dstY.put(y * dstStride + x, srcY.get(y * srcStride + x));
                }
                continue;
            }
            for (int x = 0; x < width; x++) {
                int value;
                if (x < x0 || x >= x1) {
                    value = srcY.get(y * srcStride + x) & 0xFF;
                } else {
                    mapPoint(x, y, face, mapped);
                    if (mapped[0] == x && mapped[1] == y) {
                        value = srcY.get(y * srcStride + x) & 0xFF;
                    } else {
                        value = samplePlane(srcY, srcStride, width, height, mapped[0], mapped[1]);
                    }
                }
                dstY.put(y * dstStride + x, (byte) value);
            }
        }
    }

    private void warpChroma(VideoFrame.I420Buffer src, JavaI420Buffer dst,
                            FaceResultCache.FaceResult face, int width, int height,
                            boolean isV, int[] bounds) {
        ByteBuffer srcPlane = isV ? src.getDataV() : src.getDataU();
        int srcStride = isV ? src.getStrideV() : src.getStrideU();
        ByteBuffer dstPlane = isV ? dst.getDataV() : dst.getDataU();
        int dstStride = isV ? dst.getStrideV() : dst.getStrideU();

        int cw = (width + 1) / 2;
        int ch = (height + 1) / 2;
        int x0 = Math.max(0, bounds[0] / 2 - 1);
        int y0 = Math.max(0, bounds[1] / 2 - 1);
        int x1 = Math.min(cw, (bounds[2] + 1) / 2 + 1);
        int y1 = Math.min(ch, (bounds[3] + 1) / 2 + 1);

        for (int y = 0; y < ch; y++) {
            if (y < y0 || y >= y1) {
                for (int x = 0; x < cw; x++) {
                    dstPlane.put(y * dstStride + x, srcPlane.get(y * srcStride + x));
                }
                continue;
            }
            for (int x = 0; x < cw; x++) {
                int value;
                if (x < x0 || x >= x1) {
                    value = srcPlane.get(y * srcStride + x) & 0xFF;
                } else {
                    // 在 Y 坐标空间求变形，再换回半分辨率色度坐标。
                    mapPoint(x * 2, y * 2, face, mapped);
                    if (mapped[0] == x * 2 && mapped[1] == y * 2) {
                        value = srcPlane.get(y * srcStride + x) & 0xFF;
                    } else {
                        value = samplePlane(srcPlane, srcStride, cw, ch,
                                mapped[0] * 0.5f, mapped[1] * 0.5f);
                    }
                }
                dstPlane.put(y * dstStride + x, (byte) value);
            }
        }
    }

    /**
     * 反向映射：输出像素 (x,y) 对应源图上的哪一个点。
     */
    private void mapPoint(int x, int y, FaceResultCache.FaceResult face, float[] out) {
        float sx = x;
        float sy = y;

        if (slim > 0.001f) {
            float cx = face.bboxX + face.bboxW * 0.5f;
            float cy = face.bboxY + face.bboxH * 0.5f;
            float rx = Math.max(1.0f, face.bboxW * 0.58f);
            float ry = Math.max(1.0f, face.bboxH * 0.58f);
            float nx = (x - cx) / rx;
            float ny = (y - cy) / ry;
            float d2 = nx * nx + ny * ny;
            if (d2 < 1.0f) {
                float falloff = (1.0f - d2) * (1.0f - d2);
                // 眼睛附近保持不动，避免瘦脸把五官一起挤变形。
                float eyeGuard = 1.0f;
                eyeGuard *= eyeGuardAt(x, y, face.leftEyeX, face.leftEyeY,
                        face.rightEyeX, face.rightEyeY, face.faceWidth * 0.18f);
                // 采样更靠外侧 => 输出画面里的脸更窄。
                sx = x + (x - cx) * slim * 0.34f * falloff * eyeGuard;
            }
        }

        if (eye > 0.001f) {
            float radius = Math.max(4.0f, face.faceWidth * 0.14f);
            if (!Float.isNaN(face.leftEyeX)) {
                float dx = (x - face.leftEyeX) / radius;
                float dy = (y - face.leftEyeY) / radius;
                float d2 = dx * dx + dy * dy;
                if (d2 < 1.0f) {
                    float f = (1.0f - d2) * (1.0f - d2);
                    float s = 1.0f - eye * 0.24f * f;
                    // 眼睛区域采样得更靠内 => 输出里的眼睛被放大。
                    sx = face.leftEyeX + (sx - face.leftEyeX) * s;
                    sy = face.leftEyeY + (sy - face.leftEyeY) * s;
                }
            }
            if (!Float.isNaN(face.rightEyeX)) {
                float dx = (x - face.rightEyeX) / radius;
                float dy = (y - face.rightEyeY) / radius;
                float d2 = dx * dx + dy * dy;
                if (d2 < 1.0f) {
                    float f = (1.0f - d2) * (1.0f - d2);
                    float s = 1.0f - eye * 0.24f * f;
                    sx = face.rightEyeX + (sx - face.rightEyeX) * s;
                    sy = face.rightEyeY + (sy - face.rightEyeY) * s;
                }
            }
        }

        out[0] = sx;
        out[1] = sy;
    }

    private static float eyeGuardAt(float x, float y, float lx, float ly, float rx, float ry,
                                    float radius) {
        float guard = 1.0f;
        if (!Float.isNaN(lx)) {
            float dx = (x - lx) / radius;
            float dy = (y - ly) / radius;
            float d2 = dx * dx + dy * dy;
            if (d2 < 1.0f) {
                guard = Math.min(guard, (float) Math.sqrt(d2));
            }
        }
        if (!Float.isNaN(rx)) {
            float dx = (x - rx) / radius;
            float dy = (y - ry) / radius;
            float d2 = dx * dx + dy * dy;
            if (d2 < 1.0f) {
                guard = Math.min(guard, (float) Math.sqrt(d2));
            }
        }
        return guard;
    }

    private static int samplePlane(ByteBuffer plane, int stride, int width, int height,
                                   float sx, float sy) {
        float fx = Math.max(0.0f, Math.min(width - 1.0f, sx));
        float fy = Math.max(0.0f, Math.min(height - 1.0f, sy));
        int x0 = (int) fx;
        int y0 = (int) fy;
        int x1 = Math.min(width - 1, x0 + 1);
        int y1 = Math.min(height - 1, y0 + 1);
        float tx = fx - x0;
        float ty = fy - y0;
        int a = plane.get(y0 * stride + x0) & 0xFF;
        int b = plane.get(y0 * stride + x1) & 0xFF;
        int c = plane.get(y1 * stride + x0) & 0xFF;
        int d = plane.get(y1 * stride + x1) & 0xFF;
        float top = a + (b - a) * tx;
        float bottom = c + (d - c) * tx;
        return Math.round(top + (bottom - top) * ty);
    }

    private static float clamp01(float v) {
        return Math.max(0.0f, Math.min(1.0f, v));
    }
}

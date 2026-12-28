package com.starlive.beauty;

import android.graphics.PointF;
import android.graphics.Rect;
import android.util.Log;

import com.google.android.gms.tasks.Task;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.face.Face;
import com.google.mlkit.vision.face.FaceContour;
import com.google.mlkit.vision.face.FaceDetection;
import com.google.mlkit.vision.face.FaceDetector;
import com.google.mlkit.vision.face.FaceDetectorOptions;
import com.google.mlkit.vision.face.FaceLandmark;

import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoFrame;

import java.nio.ByteBuffer;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 人脸检测处理器：ML Kit（bundled face-detection）在采集线程之外异步跑，
 * 把框、眼睛/嘴部关键点和脸部/眼睛轮廓发布到 FaceResultCache，供美颜与瘦脸使用。
 * 首版只关心本机主播自己的脸，取第一张脸；每 3 帧检测一次，不阻塞视频管线。
 */
public class FaceDetectionProcessor implements com.oney.WebRTCModule.videoEffects.VideoFrameProcessor {
    private static final String TAG = "StarliveBeautyFace";
    private static final int FRAME_SKIP = 3;

    private final FaceDetector detector;
    private final AtomicBoolean processing = new AtomicBoolean(false);
    private volatile boolean enabled = false;
    private volatile boolean released = false;
    private int frameCounter = 0;

    public FaceDetectionProcessor() {
        FaceDetectorOptions options = new FaceDetectorOptions.Builder()
                .setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_FAST)
                .setLandmarkMode(FaceDetectorOptions.LANDMARK_MODE_ALL)
                .setClassificationMode(FaceDetectorOptions.CLASSIFICATION_MODE_NONE)
                .setContourMode(FaceDetectorOptions.CONTOUR_MODE_ALL)
                .setMinFaceSize(0.15f)
                .enableTracking()
                .build();
        detector = FaceDetection.getClient(options);
    }

    public void setEnabled(boolean enabled) {
        this.enabled = enabled;
        if (!enabled) {
            invalidate();
            processing.set(false);
        }
    }

    @Override
    public VideoFrame process(VideoFrame frame, SurfaceTextureHelper textureHelper) {
        if (!enabled || released) {
            return frame;
        }
        if ((++frameCounter % FRAME_SKIP) != 0) {
            return frame;
        }
        if (!processing.compareAndSet(false, true)) {
            return frame;
        }

        VideoFrame.I420Buffer i420 = null;
        boolean releaseI420 = false;
        try {
            VideoFrame.Buffer buffer = frame.getBuffer();
            if (buffer instanceof VideoFrame.I420Buffer) {
                i420 = (VideoFrame.I420Buffer) buffer;
            } else {
                i420 = buffer.toI420();
                releaseI420 = true;
            }
            if (i420 == null) {
                processing.set(false);
                return frame;
            }

            final int srcWidth = i420.getWidth();
            final int srcHeight = i420.getHeight();
            final int rotation = frame.getRotation();
            InputImage image = createInputImage(i420, rotation);
            if (image == null) {
                processing.set(false);
                return frame;
            }

            Task<List<Face>> task = detector.process(image);
            task.addOnSuccessListener(faces -> {
                try {
                    publish(faces, rotation, srcWidth, srcHeight);
                } catch (Exception e) {
                    Log.w(TAG, "publish face result failed", e);
                    invalidate();
                } finally {
                    processing.set(false);
                }
            }).addOnFailureListener(e -> {
                Log.w(TAG, "face detection failed: " + e.getMessage());
                invalidate();
                processing.set(false);
            });
        } catch (Exception e) {
            Log.w(TAG, "face detection input failed: " + e.getMessage());
            invalidate();
            processing.set(false);
        } finally {
            if (releaseI420 && i420 != null) {
                try {
                    i420.release();
                } catch (Exception ignored) {
                }
            }
        }
        return frame;
    }

    @Override
    public void release() {
        released = true;
        enabled = false;
        try {
            detector.close();
        } catch (Exception ignored) {
        }
        invalidate();
    }

    private InputImage createInputImage(VideoFrame.I420Buffer i420, int rotation) {
        try {
            int width = i420.getWidth();
            int height = i420.getHeight();
            int ySize = width * height;
            int uvWidth = (width + 1) / 2;
            int uvHeight = (height + 1) / 2;
            byte[] nv21 = new byte[ySize + width * height / 2];

            ByteBuffer yBuffer = i420.getDataY();
            int strideY = i420.getStrideY();
            for (int row = 0; row < height; row++) {
                int src = row * strideY;
                int dst = row * width;
                for (int col = 0; col < width; col++) {
                    nv21[dst + col] = yBuffer.get(src + col);
                }
            }

            ByteBuffer uBuffer = i420.getDataU();
            ByteBuffer vBuffer = i420.getDataV();
            int strideU = i420.getStrideU();
            int strideV = i420.getStrideV();
            for (int row = 0; row < uvHeight; row++) {
                for (int col = 0; col < uvWidth; col++) {
                    int dst = ySize + row * width + col * 2;
                    if (dst + 1 >= nv21.length) {
                        continue;
                    }
                    // NV21: V first, then U.
                    nv21[dst] = vBuffer.get(row * strideV + col);
                    nv21[dst + 1] = uBuffer.get(row * strideU + col);
                }
            }

            return InputImage.fromByteArray(
                    nv21, width, height, rotation, InputImage.IMAGE_FORMAT_NV21);
        } catch (Exception e) {
            Log.w(TAG, "create InputImage failed: " + e.getMessage());
            return null;
        }
    }

    private void publish(List<Face> faces, int rotation, int srcWidth, int srcHeight) {
        if (released || faces == null || faces.isEmpty()) {
            invalidate();
            return;
        }
        FaceResultCache.FaceResult result = buildResult(faces.get(0), rotation, srcWidth, srcHeight);
        if (result == null) {
            invalidate();
            return;
        }
        FaceResultCache.getInstance().publish(result);
    }

    private void invalidate() {
        FaceResultCache.FaceResult empty = new FaceResultCache.FaceResult();
        empty.valid = false;
        FaceResultCache.getInstance().publish(empty);
    }

    private FaceResultCache.FaceResult buildResult(Face face, int rotation,
                                                   int srcWidth, int srcHeight) {
        Rect bb = face.getBoundingBox();
        if (bb == null || bb.width() <= 0 || bb.height() <= 0) {
            return null;
        }

        // ML Kit 返回的是旋转后（正立）画面的坐标，这里映射回推流用的原始 I420 坐标。
        float[] tl = unrotate(bb.left, bb.top, rotation, srcWidth, srcHeight);
        float[] tr = unrotate(bb.right, bb.top, rotation, srcWidth, srcHeight);
        float[] bl = unrotate(bb.left, bb.bottom, rotation, srcWidth, srcHeight);
        float[] br = unrotate(bb.right, bb.bottom, rotation, srcWidth, srcHeight);
        float minX = Math.min(Math.min(tl[0], tr[0]), Math.min(bl[0], br[0]));
        float minY = Math.min(Math.min(tl[1], tr[1]), Math.min(bl[1], br[1]));
        float maxX = Math.max(Math.max(tl[0], tr[0]), Math.max(bl[0], br[0]));
        float maxY = Math.max(Math.max(tl[1], tr[1]), Math.max(bl[1], br[1]));
        int bx = Math.max(0, Math.round(minX));
        int by = Math.max(0, Math.round(minY));
        int bw = Math.min(srcWidth - bx, Math.round(maxX - minX));
        int bh = Math.min(srcHeight - by, Math.round(maxY - minY));
        if (bw <= 0 || bh <= 0) {
            return null;
        }

        FaceResultCache.FaceResult r = new FaceResultCache.FaceResult();
        r.valid = true;
        r.bboxX = bx;
        r.bboxY = by;
        r.bboxW = bw;
        r.bboxH = bh;
        r.faceWidth = bw;
        r.timestampNanos = System.nanoTime();

        FaceLandmark leftEye = face.getLandmark(FaceLandmark.LEFT_EYE);
        if (leftEye != null && leftEye.getPosition() != null) {
            float[] p = unrotate(leftEye.getPosition().x, leftEye.getPosition().y,
                    rotation, srcWidth, srcHeight);
            r.leftEyeX = p[0];
            r.leftEyeY = p[1];
        }
        FaceLandmark rightEye = face.getLandmark(FaceLandmark.RIGHT_EYE);
        if (rightEye != null && rightEye.getPosition() != null) {
            float[] p = unrotate(rightEye.getPosition().x, rightEye.getPosition().y,
                    rotation, srcWidth, srcHeight);
            r.rightEyeX = p[0];
            r.rightEyeY = p[1];
        }
        FaceLandmark mouthBottom = face.getLandmark(FaceLandmark.MOUTH_BOTTOM);
        FaceLandmark mouthLeft = face.getLandmark(FaceLandmark.MOUTH_LEFT);
        FaceLandmark mouthRight = face.getLandmark(FaceLandmark.MOUTH_RIGHT);
        if (mouthBottom != null && mouthLeft != null && mouthRight != null
                && mouthBottom.getPosition() != null
                && mouthLeft.getPosition() != null
                && mouthRight.getPosition() != null) {
            float mcx = (mouthLeft.getPosition().x + mouthRight.getPosition().x) * 0.5f;
            float mcy = mouthBottom.getPosition().y;
            float[] p = unrotate(mcx, mcy, rotation, srcWidth, srcHeight);
            r.mouthX = p[0];
            r.mouthY = p[1];
        }

        r.faceContour = contourToSource(contourPoints(face, FaceContour.FACE),
                rotation, srcWidth, srcHeight);
        r.leftEyeContour = contourToSource(contourPoints(face, FaceContour.LEFT_EYE),
                rotation, srcWidth, srcHeight);
        r.rightEyeContour = contourToSource(contourPoints(face, FaceContour.RIGHT_EYE),
                rotation, srcWidth, srcHeight);
        float[] lip = lipBounds(face, rotation, srcWidth, srcHeight);
        if (lip != null) {
            r.lipBoxX = lip[0];
            r.lipBoxY = lip[1];
            r.lipBoxW = lip[2];
            r.lipBoxH = lip[3];
        }
        return r;
    }

    /** 合并上下唇四个轮廓的包围框；用于贴合嘴唇的保护区域。 */
    private float[] lipBounds(Face face, int rotation, int srcWidth, int srcHeight) {
        int[] types = {
                FaceContour.UPPER_LIP_TOP,
                FaceContour.UPPER_LIP_BOTTOM,
                FaceContour.LOWER_LIP_TOP,
                FaceContour.LOWER_LIP_BOTTOM
        };
        float minX = Float.MAX_VALUE;
        float minY = Float.MAX_VALUE;
        float maxX = -Float.MAX_VALUE;
        float maxY = -Float.MAX_VALUE;
        boolean found = false;
        for (int type : types) {
            float[] pts = contourToSource(contourPoints(face, type),
                    rotation, srcWidth, srcHeight);
            if (pts == null) {
                continue;
            }
            for (int i = 0; i + 1 < pts.length; i += 2) {
                minX = Math.min(minX, pts[i]);
                maxX = Math.max(maxX, pts[i]);
                minY = Math.min(minY, pts[i + 1]);
                maxY = Math.max(maxY, pts[i + 1]);
                found = true;
            }
        }
        if (!found || maxX <= minX || maxY <= minY) {
            return null;
        }
        return new float[]{minX, minY, maxX - minX, maxY - minY};
    }

    /** ML Kit 17.x 的 Face.getContour 返回 FaceContour 对象，点列表在 getPoints()。 */
    private List<PointF> contourPoints(Face face, int type) {
        FaceContour contour = face.getContour(type);
        return contour == null ? null : contour.getPoints();
    }

    private float[] contourToSource(List<PointF> contour, int rotation,
                                    int srcWidth, int srcHeight) {
        if (contour == null || contour.isEmpty()) {
            return null;
        }
        float[] out = new float[contour.size() * 2];
        for (int i = 0; i < contour.size(); i++) {
            PointF point = contour.get(i);
            float[] p = unrotate(point.x, point.y, rotation, srcWidth, srcHeight);
            out[i * 2] = p[0];
            out[i * 2 + 1] = p[1];
        }
        return out;
    }

    private static float[] unrotate(float ux, float uy, int rotation,
                                    int srcWidth, int srcHeight) {
        float sx;
        float sy;
        switch (rotation) {
            case 90:
                sx = uy;
                sy = (srcHeight - 1) - ux;
                break;
            case 180:
                sx = (srcWidth - 1) - ux;
                sy = (srcHeight - 1) - uy;
                break;
            case 270:
                sx = (srcWidth - 1) - uy;
                sy = ux;
                break;
            case 0:
            default:
                sx = ux;
                sy = uy;
                break;
        }
        return new float[]{sx, sy};
    }
}

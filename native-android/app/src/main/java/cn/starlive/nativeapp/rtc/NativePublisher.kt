package cn.starlive.nativeapp.rtc

import android.content.Context
import android.util.Log
import cn.starlive.nativeapp.data.ApiClient
import cn.starlive.nativeapp.data.ApiException
import cn.starlive.nativeapp.data.Room
import io.bebebus.livebeauty.LiveBeautyProcessor
import io.bebebus.livebeauty.LiveBeautyPresets
import io.bebebus.livebeauty.VideoEffectsConfig
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.Camera1Enumerator
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraEnumerator
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoCapturer
import org.webrtc.VideoSource
import org.webrtc.VideoTrack

/**
 * 原生 WHIP 推流：
 * Camera2 → Bebebus（人脸美颜/妆效/滤镜）→ VideoSource → PeerConnection → WHIP。
 * 本地预览是同一个 VideoTrack 的 sink，所以主播看到的画面就是推流画面。
 */
class NativePublisher(
    private val context: Context,
    private val api: ApiClient,
    private val onConnection: (String) -> Unit,
    private val onError: (String) -> Unit,
) {
    private var peerConnection: PeerConnection? = null
    private var videoCapturer: VideoCapturer? = null
    private var surfaceTextureHelper: SurfaceTextureHelper? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null
    private var beauty: LiveBeautyProcessor? = null
    private var beautyProcessor: BebebusVideoProcessor? = null
    private var previewRenderer: SurfaceViewRenderer? = null
    private var whipLocation: String? = null
    private var iceComplete: CompletableDeferred<Unit>? = null
    private var stopping = false

    val isRunning: Boolean get() = peerConnection != null

    suspend fun start(room: Room, renderer: SurfaceViewRenderer, config: VideoEffectsConfig) {
        if (peerConnection != null) return
        stopping = false
        RtcEnvironment.ensure(context)
        val whipUrl = api.whipUrlFor(room) ?: throw ApiException(-1, "没有拿到推流地址")
        try {
            previewRenderer = renderer
            iceComplete = CompletableDeferred()

            val factory = RtcEnvironment.factory
            val pc = factory.createPeerConnection(
                PeerConnection.RTCConfiguration(emptyList()).apply {
                    sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
                },
                observer(),
            ) ?: throw IllegalStateException("创建 PeerConnection 失败")
            peerConnection = pc

            val audioSrc = factory.createAudioSource(MediaConstraints())
            val audioTrk = factory.createAudioTrack("audio0", audioSrc)
            audioSource = audioSrc
            audioTrack = audioTrk

            val capturer = createCameraCapturer() ?: throw IllegalStateException("没有找到前置摄像头")
            videoCapturer = capturer
            val helper = SurfaceTextureHelper.create("CameraCaptureThread", RtcEnvironment.eglBase.eglBaseContext)
            surfaceTextureHelper = helper
            val source = factory.createVideoSource(false)
            videoSource = source
            val beautyEngine = LiveBeautyProcessor(appContext = context.applicationContext).also {
                it.updateConfig(config)
                it.setPipelineOptions(1, 0)
            }
            beauty = beautyEngine
            val processor = BebebusVideoProcessor(context, beautyEngine)
            beautyProcessor = processor
            source.setVideoProcessor(processor)
            val track = factory.createVideoTrack("video0", source)
            videoTrack = track
            track.addSink(renderer)

            capturer.initialize(helper, context, source.capturerObserver)
            // 低内存/少核设备降低美颜前的采集分辨率与帧率，减少 Bebebus + I420 转换的 CPU 压力；
            // 高配设备保持 640x480@30。
            val activityManager = context.getSystemService(Context.ACTIVITY_SERVICE) as? android.app.ActivityManager
            val lightDevice = activityManager?.isLowRamDevice == true ||
                Runtime.getRuntime().availableProcessors() <= 4
            capturer.startCapture(
                if (lightDevice) 480 else 640,
                if (lightDevice) 360 else 480,
                if (lightDevice) 24 else 30,
            )

            pc.addTransceiver(
                audioTrk,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY),
            )
            pc.addTransceiver(
                track,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY),
            )
            preferH264(pc)

            val offer = pc.createOfferAwait()
            pc.setLocalDescriptionAwait(offer)
            withTimeoutOrNull(2500) { iceComplete?.await() }

            val localSdp = pc.localDescription?.description ?: throw IllegalStateException("没有本地 SDP")
            val (answer, location) = api.sdpExchange(whipUrl, localSdp)
            if (answer.isBlank()) throw IllegalStateException("流媒体没有返回 answer")
            pc.setRemoteDescriptionAwait(SessionDescription(SessionDescription.Type.ANSWER, answer))
            whipLocation = location
            onConnection("live")
        } catch (e: Exception) {
            cleanup()
            throw e
        }
    }

    fun updateBeautyConfig(config: VideoEffectsConfig) {
        beauty?.updateConfig(config)
    }

    fun setMirror(mirror: Boolean) {
        beautyProcessor?.mirror = mirror
    }

    fun stop() {
        stopping = true
        cleanup()
    }

    private fun observer(): PeerConnection.Observer = object : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState) {}
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
            if (!stopping) onConnection(state.name.lowercase())
        }

        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
            onConnection(newState.name.lowercase())
            if (newState == PeerConnection.PeerConnectionState.FAILED && !stopping) {
                onError("推流连接已断开，请检查网络后重试")
            }
        }

        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) iceComplete?.complete(Unit)
        }

        override fun onIceCandidate(candidate: IceCandidate) {}
        override fun onIceCandidatesRemoved(candidates: Array<IceCandidate>) {}
        override fun onAddStream(stream: MediaStream) {}
        override fun onRemoveStream(stream: MediaStream) {}
        override fun onDataChannel(channel: DataChannel) {}
        override fun onRenegotiationNeeded() {}
        override fun onAddTrack(receiver: RtpReceiver, streams: Array<MediaStream>) {}
    }

    private fun createCameraCapturer(): VideoCapturer? {
        val enumerator: CameraEnumerator = if (Camera2Enumerator.isSupported(context)) {
            Camera2Enumerator(context)
        } else {
            Camera1Enumerator(true)
        }
        val names = enumerator.deviceNames
        val front = names.firstOrNull { enumerator.isFrontFacing(it) } ?: names.firstOrNull() ?: return null
        return enumerator.createCapturer(front, null)
    }

    private fun preferH264(pc: PeerConnection) {
        try {
            val caps = RtcEnvironment.factory.getRtpSenderCapabilities(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO)
            val h264 = caps.codecs.filter { it.mimeType.equals("video/H264", ignoreCase = true) }
            if (h264.isEmpty()) return
            pc.transceivers.forEach { transceiver ->
                if (transceiver.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO) {
                    transceiver.setCodecPreferences(h264)
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "H264 preference failed", e)
        }
    }

    private fun cleanup() {
        stopping = true
        val renderer = previewRenderer
        val track = videoTrack
        if (renderer != null && track != null) {
            runCatching { track.removeSink(renderer) }
        }
        previewRenderer = null
        runCatching { videoCapturer?.stopCapture() }
        runCatching { videoCapturer?.dispose() }
        videoCapturer = null
        runCatching { surfaceTextureHelper?.dispose() }
        surfaceTextureHelper = null
        runCatching { videoSource?.dispose() }
        videoSource = null
        runCatching { videoTrack?.dispose() }
        videoTrack = null
        runCatching { audioTrack?.dispose() }
        audioTrack = null
        runCatching { audioSource?.dispose() }
        audioSource = null
        runCatching { peerConnection?.close() }
        runCatching { peerConnection?.dispose() }
        peerConnection = null
        beautyProcessor = null
        beauty = null
        val location = whipLocation
        whipLocation = null
        if (location != null) {
            CoroutineScope(Dispatchers.IO).launch { api.deleteSession(location) }
        }
    }

    companion object {
        private const val TAG = "NativePublisher"
    }
}

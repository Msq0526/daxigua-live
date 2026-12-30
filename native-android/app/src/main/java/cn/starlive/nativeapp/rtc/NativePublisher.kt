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

    // 主播开播中接私密通话时的第二路推流：复用主推流的摄像头 / 麦克风轨道，推到 pvo_<callId>。
    // 同一个摄像头不能重复打开，所以不能另起一个 NativePublisher。
    private var secondaryPc: PeerConnection? = null
    private var secondaryWhipLocation: String? = null

    val isRunning: Boolean get() = peerConnection != null
    val isSecondaryRunning: Boolean get() = secondaryPc != null

    suspend fun start(room: Room, renderer: SurfaceViewRenderer, config: VideoEffectsConfig) {
        val whipUrl = api.whipUrlFor(room) ?: throw ApiException(-1, "没有拿到推流地址")
        startWithUrl(whipUrl, renderer, config)
    }

    /** 按指定 WHIP 地址推流（连麦麦位 / 私密通话复用同一套采集+美颜管线）。 */
    suspend fun startWithUrl(whipUrl: String, renderer: SurfaceViewRenderer, config: VideoEffectsConfig) {
        if (peerConnection != null) return
        stopping = false
        RtcEnvironment.ensure(context)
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

    /**
     * 第二路 WHIP（主播私密通话 pvo 流）：复用已经采集好的视频 / 音频轨道，不再打开摄像头。
     * 主推流关闭时会连同第二路一起清理；通话挂断时调用 stopSecondary()。
     */
    suspend fun startSecondaryWithUrl(whipUrl: String) {
        if (secondaryPc != null) return
        val v = videoTrack ?: throw IllegalStateException("主推流尚未启动")
        val a = audioTrack ?: throw IllegalStateException("主推流尚未启动")
        RtcEnvironment.ensure(context)
        try {
            val factory = RtcEnvironment.factory
            val ice = CompletableDeferred<Unit>()
            val pc = factory.createPeerConnection(
                PeerConnection.RTCConfiguration(emptyList()).apply {
                    sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
                },
                observer(ice, notifyConnection = false, errorMessage = "私密通话推流失败，请检查网络后重试"),
            ) ?: throw IllegalStateException("创建 PeerConnection 失败")
            secondaryPc = pc
            pc.addTransceiver(
                a,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY),
            )
            pc.addTransceiver(
                v,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY),
            )
            preferH264(pc)
            val offer = pc.createOfferAwait()
            pc.setLocalDescriptionAwait(offer)
            withTimeoutOrNull(2500) { ice.await() }
            val localSdp = pc.localDescription?.description ?: throw IllegalStateException("没有本地 SDP")
            val (answer, location) = api.sdpExchange(whipUrl, localSdp)
            if (answer.isBlank()) throw IllegalStateException("流媒体没有返回 answer")
            pc.setRemoteDescriptionAwait(SessionDescription(SessionDescription.Type.ANSWER, answer))
            secondaryWhipLocation = location
        } catch (e: Exception) {
            cleanupSecondary()
            throw e
        }
    }

    /** 停止第二路推流（私密通话挂断后） */
    fun stopSecondary() {
        cleanupSecondary()
    }

    /** 本地预览挂接 / 摘除（同一视频轨道可以挂多个渲染器；主播通话页用自己小窗预览） */
    fun attachRenderer(renderer: SurfaceViewRenderer) {
        runCatching { videoTrack?.addSink(renderer) }
    }

    fun detachRenderer(renderer: SurfaceViewRenderer) {
        runCatching { videoTrack?.removeSink(renderer) }
    }

    fun updateBeautyConfig(config: VideoEffectsConfig) {
        beauty?.updateConfig(config)
    }

    fun setMirror(mirror: Boolean) {
        beautyProcessor?.mirror = mirror
    }

    /** 麦克风开关（私密通话里用）：只影响本路推流的声音。 */
    fun setAudioEnabled(enabled: Boolean) {
        runCatching { audioTrack?.setEnabled(enabled) }
    }

    /** 摄像头开关：关闭后本路只推音频（画面停在最后一帧）。 */
    fun setVideoEnabled(enabled: Boolean) {
        runCatching { videoTrack?.setEnabled(enabled) }
    }

    fun stop() {
        stopping = true
        cleanup()
    }

    private fun observer(
        ice: CompletableDeferred<Unit>? = iceComplete,
        notifyConnection: Boolean = true,
        errorMessage: String = "推流连接已断开，请检查网络后重试",
    ): PeerConnection.Observer = object : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState) {}
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
            if (!stopping && notifyConnection) onConnection(state.name.lowercase())
        }

        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
            if (notifyConnection) onConnection(newState.name.lowercase())
            if (newState == PeerConnection.PeerConnectionState.FAILED && !stopping) {
                onError(errorMessage)
            }
        }

        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) ice?.complete(Unit)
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

    private fun cleanupSecondary() {
        val pc = secondaryPc
        secondaryPc = null
        val location = secondaryWhipLocation
        secondaryWhipLocation = null
        runCatching { pc?.close() }
        runCatching { pc?.dispose() }
        if (location != null) {
            CoroutineScope(Dispatchers.IO).launch { api.deleteSession(location) }
        }
    }

    private fun cleanup() {
        stopping = true
        cleanupSecondary()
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

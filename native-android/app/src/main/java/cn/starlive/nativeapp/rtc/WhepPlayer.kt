package cn.starlive.nativeapp.rtc

import android.content.Context
import android.util.Log
import cn.starlive.nativeapp.data.ApiClient
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoTrack

/**
 * WHEP 低延迟观众端。只接收音视频，不采集本机摄像头。
 * 连接失败由 [onFailed] 通知上层，WatchScreen 会切到 HLS 兜底。
 */
class WhepPlayer(
    private val context: Context,
    private val api: ApiClient,
    private val onFailed: (String) -> Unit,
    private val onConnected: () -> Unit = {},
) {
    private var peerConnection: PeerConnection? = null
    private var videoTrack: VideoTrack? = null
    private var renderer: SurfaceViewRenderer? = null
    private var location: String? = null
    private var iceComplete: CompletableDeferred<Unit>? = null
    private var stopping = false

    suspend fun start(whepUrl: String, view: SurfaceViewRenderer) {
        stop()
        stopping = false
        RtcEnvironment.ensure(context)
        renderer = view
        iceComplete = CompletableDeferred()
        try {
            val pc = RtcEnvironment.factory.createPeerConnection(
                PeerConnection.RTCConfiguration(emptyList()).apply {
                    sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
                },
                observer(),
            ) ?: throw IllegalStateException("创建 WHEP PeerConnection 失败")
            peerConnection = pc
            pc.addTransceiver(
                MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY),
            )
            pc.addTransceiver(
                MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY),
            )
            val offer = pc.createOfferAwait()
            pc.setLocalDescriptionAwait(offer)
            withTimeoutOrNull(2000) { iceComplete?.await() }
            val local = pc.localDescription?.description ?: throw IllegalStateException("没有 WHEP offer SDP")
            val (answer, loc) = api.sdpExchange(whepUrl, local)
            if (answer.isBlank()) throw IllegalStateException("WHEP 没有返回 answer")
            pc.setRemoteDescriptionAwait(SessionDescription(SessionDescription.Type.ANSWER, answer))
            location = loc
        } catch (e: Exception) {
            stop()
            throw e
        }
    }

    fun stop() {
        stopping = true
        renderer?.let { r -> videoTrack?.let { runCatching { it.removeSink(r) } } }
        videoTrack = null
        renderer = null
        runCatching { peerConnection?.close() }
        runCatching { peerConnection?.dispose() }
        peerConnection = null
        val loc = location
        location = null
        if (loc != null) {
            CoroutineScope(Dispatchers.IO).launch { api.deleteSession(loc) }
        }
    }

    private fun attachTrack(receiver: RtpReceiver) {
        val track = receiver.track()
        if (track is VideoTrack) {
            videoTrack = track
            renderer?.let { track.addSink(it) }
        }
    }

    private fun observer(): PeerConnection.Observer = object : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState) {}
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
            if (!stopping && (state == PeerConnection.IceConnectionState.FAILED ||
                    state == PeerConnection.IceConnectionState.CLOSED)) {
                onFailed("WHEP 连接失败")
            }
        }

        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
            if (!stopping && newState == PeerConnection.PeerConnectionState.CONNECTED) {
                onConnected()
            }
            if (!stopping && (newState == PeerConnection.PeerConnectionState.FAILED ||
                    newState == PeerConnection.PeerConnectionState.CLOSED)) {
                onFailed("WHEP 连接失败")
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
        override fun onAddTrack(receiver: RtpReceiver, streams: Array<MediaStream>) {
            attachTrack(receiver)
        }

        override fun onTrack(transceiver: RtpTransceiver) {
            attachTrack(transceiver.receiver)
        }
    }

    companion object {
        private const val TAG = "WhepPlayer"
    }
}

package cn.starlive.nativeapp.data

data class User(
    val id: String = "",
    val name: String = "",
    val username: String = "",
    val email: String = "",
    val avatarUrl: String? = null,
    val isSuperAdmin: Boolean = false,
    val permissions: List<String> = emptyList(),
    val levelBadge: String = "",
    val banned: Boolean = false,
    val muted: Boolean = false,
    val createdAt: Long = 0L,
) {
    val canBroadcast: Boolean
        get() = !isSuperAdmin && permissions.contains("broadcast")
}

data class BroadcastApplication(
    val id: String = "",
    val status: String = "",
    val note: String = "",
    val rejectReason: String = "",
    val createdAt: Long = 0L,
    val reviewedAt: Long = 0L,
)

data class Room(
    val id: String,
    val title: String = "",
    val ownerId: String = "",
    val isPublic: Boolean = true,
    val status: String = "idle",
    val announcement: String = "",
    val roomType: String = "normal",
    val playbackUrl: String? = null,
    val whepUrl: String? = null,
    val streamId: String? = null,
    val streamKey: String? = null,
    val publishToken: String? = null,
    val playSid: String? = null,
    val whipUrl: String? = null,
    val viewerCount: Int = 0,
    val registeredCount: Int = 0,
    val guestCount: Int = 0,
    val isPaid: Boolean = false,
    val pricePerMinCoins: Int = 0,
    val banned: Boolean = false,
    val watchDenied: String? = null,
    val createdAt: Long = 0L,
    val canModerate: Boolean = false,
    val tags: List<String> = emptyList(),
    val hostBusy: PvBusy? = null,
) {
    val isLive: Boolean get() = status == "active" || status == "connected"
}

data class AuthResult(val user: User, val token: String)

data class WatchAuthorization(
    val mode: String = "trial",
    val remainingSeconds: Int? = null,
    val watchedSeconds: Int? = null,
    val playSid: String? = null,
    val deniedReason: String? = null,
    val denied: Boolean = false,
)

data class Danmaku(
    val id: String = "",
    val name: String = "",
    val content: String = "",
    val ts: Long = 0L,
    val userId: String? = null,
    val guestId: String? = null,
    val entry: Boolean = false,
    val effectTier: Int = 0,
    val levelBadge: String = "",
)

data class PvBusy(
    val inCall: Boolean = false,
    val expiresAt: Long = 0L,
    val minutes: Int = 0,
    val startedAt: Long = 0L,
)

data class MicSeat(
    val id: String = "",
    val roomId: String = "",
    val userId: String = "",
    val userName: String = "",
    val seatNo: Int = 0,
    val priceCoins: Int = 0,
    val status: String = "",
    val playbackUrl: String? = null,
    val whepUrl: String? = null,
)

data class MicInfo(
    val enabled: Boolean = false,
    val priceCoins: Int = 0,
    val maxSeats: Int = 0,
    val activeSeats: List<MicSeat> = emptyList(),
    val pending: List<MicSeat> = emptyList(),
    val pendingCount: Int = 0,
    val myApplication: MicSeat? = null,
    val isOwner: Boolean = false,
)

data class PvPackage(
    val minutes: Int = 0,
    val coins: Int = 0,
)

data class PvCall(
    val callId: String = "",
    val status: String = "pending",
    val minutes: Int = 0,
    val expiresAt: Long = 0L,
    val whipUrl: String? = null,
    val playbackUrl: String? = null,
    val sid: String? = null,
    val peerWhepUrl: String? = null,
    val peerPlaybackUrl: String? = null,
    val userName: String = "",
)

data class PvOwnerActive(
    val id: String = "",
    val userName: String = "",
    val minutes: Int = 0,
    val expiresAt: Long = 0L,
    val sid: String = "",
    val whepUrl: String? = null,
    val playbackUrl: String? = null,
    val ownerWhipUrl: String? = null,
    val ownerPlaybackUrl: String? = null,
)

data class PvPending(
    val id: String = "",
    val userName: String = "",
    val minutes: Int = 0,
)

data class PvCallView(
    val pvEnabled: Boolean = false,
    val pvAvailable: Boolean = false,
    val packages: List<PvPackage> = emptyList(),
    val isOwner: Boolean = false,
    val myCall: PvCall? = null,
    val ownerActive: PvOwnerActive? = null,
    val ownerPending: List<PvPending> = emptyList(),
    val pendingCount: Int = 0,
    val busy: PvBusy? = null,
)

data class EarningsSummary(
    val label: String = "",
    val totalCoins: Int = 0,
    val sessionCount: Int = 0,
    val giftCount: Int = 0,
    val avgCoins: Int = 0,
    val daily: List<EarningsDaily> = emptyList(),
    val sessions: List<EarningsSession> = emptyList(),
)

data class EarningsDaily(
    val date: String = "",
    val coins: Int = 0,
    val sessionCount: Int = 0,
    val giftCount: Int = 0,
)

data class EarningsSession(
    val id: String = "",
    val roomId: String = "",
    val title: String? = null,
    val startedAt: Long = 0L,
    val endedAt: Long? = null,
    val durationSeconds: Int = 0,
    val coins: Int = 0,
    val giftCount: Int = 0,
    val status: String = "",
)

data class ChatEntry(
    val id: String = "",
    val name: String = "",
    val content: String = "",
    val ts: Long = 0L,
    val entry: Boolean = false,
    val effectTier: Int = 0,
    val levelBadge: String = "",
    val userId: String? = null,
    val guestId: String? = null,
)

data class Gift(
    val id: String = "",
    val name: String = "",
    val price: Int = 0,
    val icon: String = "",
)

data class GiftEvent(
    val id: String = "",
    val fromName: String = "",
    val fromUserId: String = "",
    val giftId: String = "",
    val giftName: String = "",
    val giftIcon: String = "",
    val price: Int = 0,
    val count: Int = 1,
    val ts: Long = 0L,
)

data class Redpacket(
    val id: String = "",
    val roomId: String = "",
    val senderId: String = "",
    val total: Int = 0,
    val count: Int = 0,
    val mode: String = "random",
    val claimed: Int = 0,
    val expired: Boolean = false,
    val empty: Boolean = false,
    val refunded: Boolean = false,
)

data class PaymentOrder(
    val orderId: String = "",
    val amount: Double = 0.0,
    val coins: Int = 0,
    val provider: String = "",
    val status: String = "pending",
    val remarkCode: String = "",
    val createdAt: Long = 0L,
)

data class CreatedPayment(
    val orderId: String = "",
    val amount: Double = 0.0,
    val coins: Int = 0,
    val remarkCode: String = "",
    val payType: String = "",
    val payPayload: String = "",
)

data class ManualPayment(
    val orderId: String = "",
    val remarkCode: String = "",
    val amount: Double = 0.0,
    val coins: Int = 0,
    val qrAlipay: String = "",
    val qrWechat: String = "",
    val tip: String = "",
    val currencyName: String = "西瓜币",
)

data class Balance(
    val coins: Int = 0,
    val totalRecharged: Int = 0,
    val totalWithdrawn: Int = 0,
)

data class VipPackage(
    val days: Int = 0,
    val coins: Int = 0,
    val permanent: Boolean = false,
)

data class VipStatus(
    val active: Boolean = false,
    val expiresAt: Long = 0L,
    val priceCoins: Int = 0,
    val durationHours: Int = 0,
    val enabled: Boolean = false,
    val freeTrialSeconds: Int = 0,
    val permanent: Boolean = false,
    val packages: List<VipPackage> = emptyList(),
)

data class SystemFeatures(
    val vodEnabled: Boolean = false,
    val momentsEnabled: Boolean = false,
    val paidRoomEnabled: Boolean = false,
    val webrtcPlaybackEnabled: Boolean = true,
    val lotteryEnabled: Boolean = false,
    val registrationEnabled: Boolean = true,
    val emailVerifyRequired: Boolean = true,
    val inviteCodeEnabled: Boolean = false,
    val passwordPolicyEnabled: Boolean = false,
)

data class VodCard(
    val id: String = "",
    val name: String = "",
    val cover: String? = null,
    val category: String = "",
    val playCount: Int = 0,
)

data class VodTag(
    val id: String = "",
    val name: String = "",
    val count: Int = 0,
)

data class AppUpdateInfo(
    val version: String,
    val url: String,
    val sizeBytes: Long,
)

data class AppUpdateUi(
    val version: String,
    val url: String,
    val sizeBytes: Long,
    val downloading: Boolean = false,
    val progress: Int = 0,
    val readyPath: String? = null,
    val error: String = "",
)

class ApiException(val code: Int, message: String) : Exception(message)

/** 与 packages/shared/src/error-codes.ts 的 ErrorCode.PASSWORD_CHANGE_REQUIRED 一致 */
const val ERR_PASSWORD_CHANGE_REQUIRED = 8001

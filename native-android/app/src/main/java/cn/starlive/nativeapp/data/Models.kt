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
) {
    val canBroadcast: Boolean
        get() = !isSuperAdmin && permissions.contains("broadcast")
}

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
)

data class Gift(
    val id: String = "",
    val name: String = "",
    val price: Int = 0,
)

data class GiftEvent(
    val id: String = "",
    val fromName: String = "",
    val giftId: String = "",
    val giftName: String = "",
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

package cn.starlive.nativeapp.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import cn.starlive.nativeapp.BuildConfig

/**
 * 原生客户端本地存储。
 * - token 只放 Android Keystore 加密的 SharedPreferences；Keystore 不可用时仅保存在本次进程内存，
 *   不再退回明文 SharedPreferences。
 * - 服务器地址、上次账号、用户缓存放普通私有存储（不含 token/密码）。
 */
class AppPrefs(context: Context) {
    private val appContext = context.applicationContext
    private val plain: SharedPreferences =
        appContext.getSharedPreferences("starlive_native", Context.MODE_PRIVATE)
    private var memoryToken: String? = null

    private val secure: SharedPreferences? by lazy {
        try {
            val masterKey = MasterKey.Builder(appContext)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                appContext,
                "starlive_native_secure",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        } catch (_: Exception) {
            null
        }
    }

    var serverUrl: String
        get() {
            val saved = plain.getString(KEY_SERVER, null)?.trim().orEmpty()
            return saved.ifEmpty { BuildConfig.DEFAULT_SERVER_URL.trim() }
        }
        set(value) {
            plain.edit().putString(KEY_SERVER, value.trim()).apply()
        }

    /** 备用服务器地址（/system/endpoints 下发）：主地址网络失败时自动切换 */
    var serverFallbacks: List<String>
        get() = plain.getString(KEY_SERVER_FALLBACKS, null)
            ?.split(",")
            ?.map { it.trim() }
            ?.filter { it.isNotEmpty() }
            ?: emptyList()
        set(value) {
            plain.edit().putString(KEY_SERVER_FALLBACKS, value.distinct().joinToString(",")).apply()
        }

    var token: String?
        get() = secure?.getString(KEY_TOKEN, null) ?: memoryToken
        set(value) {
            val store = secure
            if (store == null) {
                memoryToken = value
                return
            }
            if (value.isNullOrBlank()) {
                memoryToken = null
                store.edit().remove(KEY_TOKEN).apply()
            } else {
                memoryToken = null
                store.edit().putString(KEY_TOKEN, value).apply()
            }
        }

    var userJson: String?
        get() = plain.getString(KEY_USER, null)
        set(value) {
            if (value == null) plain.edit().remove(KEY_USER).apply()
            else plain.edit().putString(KEY_USER, value).apply()
        }

    var lastAccount: String
        get() = plain.getString(KEY_LAST_ACCOUNT, "").orEmpty()
        set(value) {
            plain.edit().putString(KEY_LAST_ACCOUNT, value).apply()
        }

    var beautyJson: String?
        get() = plain.getString(KEY_BEAUTY, null)
        set(value) {
            if (value == null) plain.edit().remove(KEY_BEAUTY).apply()
            else plain.edit().putString(KEY_BEAUTY, value).apply()
        }

    companion object {
        private const val KEY_SERVER = "serverUrl"
        private const val KEY_SERVER_FALLBACKS = "serverFallbacks"
        private const val KEY_TOKEN = "token"
        private const val KEY_USER = "user"
        private const val KEY_LAST_ACCOUNT = "lastAccount"
        private const val KEY_BEAUTY = "beauty"
    }
}

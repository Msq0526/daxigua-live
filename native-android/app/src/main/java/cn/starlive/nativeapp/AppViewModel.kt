package cn.starlive.nativeapp

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import cn.starlive.nativeapp.data.ApiClient
import cn.starlive.nativeapp.data.ApiException
import cn.starlive.nativeapp.data.AppPrefs
import cn.starlive.nativeapp.data.AppUpdateUi
import cn.starlive.nativeapp.data.ERR_PASSWORD_CHANGE_REQUIRED
import cn.starlive.nativeapp.data.PASSWORD_POLICY_HINT
import cn.starlive.nativeapp.data.Room
import cn.starlive.nativeapp.data.SystemFeatures
import cn.starlive.nativeapp.data.User
import cn.starlive.nativeapp.data.passwordMeetsPolicy
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import java.io.File

sealed interface AppScreen {
    data object Login : AppScreen
    data object Register : AppScreen
    data object Home : AppScreen
    data object Me : AppScreen
    data object Recharge : AppScreen
    data object Withdraw : AppScreen
    data object Earnings : AppScreen
    data object Rank : AppScreen
    data object Moments : AppScreen
    data object Vod : AppScreen
    data class Broadcast(val roomId: String? = null) : AppScreen
    data class Watch(val roomId: String) : AppScreen
    data class Profile(val userId: String? = null) : AppScreen
}

class AppViewModel(application: Application) : AndroidViewModel(application) {
    val prefs = AppPrefs(application)
    val api = ApiClient(prefs)

    private val _screen = MutableStateFlow<AppScreen>(AppScreen.Login)
    val screen = _screen.asStateFlow()

    private val _user = MutableStateFlow<User?>(null)
    val user = _user.asStateFlow()

    private val _rooms = MutableStateFlow<List<Room>>(emptyList())
    val rooms = _rooms.asStateFlow()

    private val _booting = MutableStateFlow(true)
    val booting = _booting.asStateFlow()

    private val _message = MutableStateFlow<String?>(null)
    val message = _message.asStateFlow()

    /** 登录发现密码强度不达标：登录页切换到强制改密表单（不保存旧密码） */
    private val _forcePasswordChange = MutableStateFlow(false)
    val forcePasswordChange = _forcePasswordChange.asStateFlow()

    private val _features = MutableStateFlow(SystemFeatures())
    val features = _features.asStateFlow()

    /** 后台自定义的货币名称（如西瓜币）；各页面统一读这个，避免写死「星币」。 */
    private val _currencyName = MutableStateFlow("西瓜币")
    val currencyName = _currencyName.asStateFlow()

    private val _updateUi = MutableStateFlow<AppUpdateUi?>(null)
    val updateUi = _updateUi.asStateFlow()

    private var lastUpdateCheckAt = 0L

    val initialServer: String get() = prefs.serverUrl
    val lastAccount: String get() = prefs.lastAccount

    init {
        viewModelScope.launch { refreshFeaturesInternal() }
        viewModelScope.launch { refreshPublicConfigInternal() }
        viewModelScope.launch { refreshEndpointsInternal() }
        viewModelScope.launch { boot() }
    }

    private suspend fun refreshPublicConfigInternal() {
        val cfg = runCatching { api.publicConfig() }.getOrNull() ?: return
        val name = cfg.optString("currencyName").trim()
        if (name.isNotEmpty()) _currencyName.value = name
    }

    private suspend fun refreshFeaturesInternal() {
        val f = runCatching { api.systemFeatures() }.getOrNull() ?: return
        _features.value = f
    }

    /** 启动后拉一次备用域名（/system/endpoints），主地址连不上时自动切换。 */
    private suspend fun refreshEndpointsInternal() {
        val list = runCatching { api.endpoints() }.getOrDefault(emptyList())
        if (list.isNotEmpty()) {
            prefs.serverFallbacks = list
        }
    }

    fun refreshFeatures() {
        viewModelScope.launch { refreshFeaturesInternal() }
    }

    private suspend fun boot() {
        try {
            val token = prefs.token
            if (!token.isNullOrBlank()) {
                val cached = api.cachedUser()
                val user = runCatching { api.me() }.getOrNull()
                if (user != null) {
                    _user.value = user
                    prefs.userJson = api.encodeUser(user)
                    _screen.value = AppScreen.Home
                    refreshRoomsInternal()
                    checkForUpdate(silent = true)
                    return
                }
                // 网络失败但有缓存资料时先保留登录态；token 被 me() 清掉说明服务端明确失效。
                if (cached != null && prefs.token != null && api.serverUrl.isNotBlank()) {
                    _user.value = cached
                    _screen.value = AppScreen.Home
                    runCatching { refreshRoomsInternal() }
                    checkForUpdate(silent = true)
                    return
                }
                prefs.token = null
                prefs.userJson = null
            }
        } finally {
            _booting.value = false
        }
        if (_screen.value !is AppScreen.Home) _screen.value = AppScreen.Login
    }

    fun login(account: String, password: String, serverUrl: String, onDone: () -> Unit) {
        val normalized = api.normalizeServerUrl(serverUrl)
        if (normalized == null) {
            _message.value = "地址格式不正确；公网服务器必须使用 https://"
            onDone()
            return
        }
        if (account.isBlank() || password.isBlank()) {
            _message.value = "请输入账号和密码"
            onDone()
            return
        }
        viewModelScope.launch {
            try {
                api.updateServerUrl(normalized)
                val result = api.login(account.trim(), password)
                _forcePasswordChange.value = false
                _user.value = result.user
                _screen.value = AppScreen.Home
                _message.value = null
                refreshRoomsInternal()
                refreshPublicConfigInternal()
                checkForUpdate(silent = true)
            } catch (e: Exception) {
                if (e is ApiException && e.code == ERR_PASSWORD_CHANGE_REQUIRED) {
                    // 登录没有成功，不保留任何旧会话，避免重启后绕过强制改密
                    prefs.token = null
                    prefs.userJson = null
                    _forcePasswordChange.value = true
                    _message.value = "密码强度不达标，请先修改密码"
                } else {
                    _message.value = humanError(e)
                }
            } finally {
                onDone()
            }
        }
    }

    /** 被密码策略拦下后：改密成功即同一次请求完成登录。 */
    fun forceChangePassword(
        account: String,
        oldPassword: String,
        newPassword: String,
        onDone: (Boolean) -> Unit,
    ) {
        if (account.isBlank() || oldPassword.isBlank()) {
            _message.value = "请输入账号和当前密码"
            onDone(false)
            return
        }
        if (!passwordMeetsPolicy(newPassword)) {
            _message.value = "新密码需满足：$PASSWORD_POLICY_HINT"
            onDone(false)
            return
        }
        viewModelScope.launch {
            try {
                val result = api.forceChangePassword(account.trim(), oldPassword, newPassword)
                _forcePasswordChange.value = false
                _user.value = result.user
                _screen.value = AppScreen.Home
                _message.value = null
                refreshRoomsInternal()
                refreshPublicConfigInternal()
                checkForUpdate(silent = true)
                onDone(true)
            } catch (e: Exception) {
                _message.value = humanError(e)
                onDone(false)
            }
        }
    }

    fun cancelForcePasswordChange() {
        _forcePasswordChange.value = false
        _message.value = null
    }

    fun openRegister() {
        _forcePasswordChange.value = false
        _screen.value = AppScreen.Register
    }

    fun goLogin() {
        _screen.value = AppScreen.Login
    }

    fun register(
        username: String,
        password: String,
        email: String,
        emailCode: String,
        inviteCode: String,
        serverUrl: String,
        onDone: () -> Unit,
    ) {
        val normalized = api.normalizeServerUrl(serverUrl)
        if (normalized == null) {
            _message.value = "地址格式不正确；公网服务器必须使用 https://"
            onDone()
            return
        }
        if (username.isBlank() || password.isBlank()) {
            _message.value = "请输入用户名和密码"
            onDone()
            return
        }
        if (password.length < 6) {
            _message.value = "密码至少 6 位"
            onDone()
            return
        }
        viewModelScope.launch {
            try {
                api.updateServerUrl(normalized)
                val result = api.register(
                    username = username.trim(),
                    password = password,
                    email = email.trim().ifBlank { null },
                    emailCode = emailCode.trim().ifBlank { null },
                    inviteCode = inviteCode.trim().ifBlank { null },
                )
                prefs.lastAccount = username.trim()
                _user.value = result.user
                _screen.value = AppScreen.Home
                _message.value = "注册成功，已自动登录"
                refreshRoomsInternal()
                refreshPublicConfigInternal()
                checkForUpdate(silent = true)
            } catch (e: Exception) {
                _message.value = humanError(e)
            } finally {
                onDone()
            }
        }
    }

    fun updateProfile(
        name: String,
        email: String,
        avatarUrl: String,
        onDone: (Boolean) -> Unit,
    ) {
        val n = name.trim()
        if (n.isEmpty() || n.length > 20) {
            _message.value = "昵称需 1-20 位字符"
            onDone(false)
            return
        }
        viewModelScope.launch {
            try {
                val updated = api.updateProfile(n, email.trim(), avatarUrl.trim())
                _user.value = updated
                _message.value = "资料已更新"
                onDone(true)
            } catch (e: Exception) {
                _message.value = humanError(e)
                onDone(false)
            }
        }
    }

    fun changePassword(oldPassword: String, newPassword: String, onDone: (Boolean) -> Unit) {
        val policyOn = _features.value.passwordPolicyEnabled
        val weak = if (policyOn) !passwordMeetsPolicy(newPassword) else newPassword.length < 6
        if (weak) {
            _message.value = if (policyOn) "新密码需满足：$PASSWORD_POLICY_HINT" else "新密码至少 6 位"
            onDone(false)
            return
        }
        viewModelScope.launch {
            try {
                api.changePassword(oldPassword, newPassword)
                _message.value = "密码已修改，本机保持登录"
                onDone(true)
            } catch (e: Exception) {
                _message.value = humanError(e)
                onDone(false)
            }
        }
    }

    fun logout() {
        prefs.token = null
        prefs.userJson = null
        _user.value = null
        _rooms.value = emptyList()
        _screen.value = AppScreen.Login
    }

    fun refreshRooms() {
        viewModelScope.launch { refreshRoomsInternal() }
    }

    /** 首页搜索/回退时直接换列表内容；不触发网络。 */
    fun setRooms(list: List<Room>) {
        _rooms.value = list
    }

    private suspend fun refreshRoomsInternal() {
        try {
            _rooms.value = api.plaza()
        } catch (e: Exception) {
            if (e is ApiException && e.code == 401) {
                logout()
                _message.value = "登录已失效，请重新登录"
            } else {
                _message.value = humanError(e)
            }
        }
    }

    fun openMe() {
        _screen.value = AppScreen.Me
    }

    fun openRecharge() {
        _screen.value = AppScreen.Recharge
    }

    fun openWithdraw() {
        _screen.value = AppScreen.Withdraw
    }

    fun openEarnings() {
        _screen.value = AppScreen.Earnings
    }

    fun openRank() {
        _screen.value = AppScreen.Rank
    }

    fun openMoments() {
        _screen.value = AppScreen.Moments
    }

    fun openVod() {
        _screen.value = AppScreen.Vod
    }

    fun openBroadcast() {
        _screen.value = AppScreen.Broadcast()
    }

    /**
     * 重新拉取 /auth/me：服务端后台刚授予开播权限 / 收回权限、封禁状态变化时，
     * 不用杀进程重建登录态。失败（网络抖动）保留现有 user，不把用户踢下线。
     */
    fun refreshUser() {
        viewModelScope.launch {
            val fresh = runCatching { api.me() }.getOrNull() ?: return@launch
            _user.value = fresh
            prefs.userJson = api.encodeUser(fresh)
        }
    }

    fun openWatch(roomId: String) {
        _screen.value = AppScreen.Watch(roomId)
    }

    fun openProfile() {
        _screen.value = AppScreen.Profile()
    }

    fun goHome() {
        _screen.value = AppScreen.Home
    }

    fun showMessage(text: String) {
        _message.value = text
    }

    fun clearMessage() {
        _message.value = null
    }

    /**
     * 检查最新 APK。自动检查只做一次（每次进程启动）；「检查更新」按钮可以强制重查。
     * App 2.0.1 起才带此功能，2.0.0 用户需先手动装一次 2.0.1，之后才能陆续收到应用内升级。
     */
    fun checkForUpdate(silent: Boolean = false) {
        if (silent && _user.value == null) return
        if (_updateUi.value?.downloading == true) return
        val now = System.currentTimeMillis()
        if (silent && (
                _updateUi.value != null ||
                (lastUpdateCheckAt > 0 && now - lastUpdateCheckAt < 10 * 60 * 1000L)
                )
        ) return
        lastUpdateCheckAt = now
        viewModelScope.launch {
            try {
                val latest = api.appLatest()
                if (latest == null) {
                    if (!silent) _message.value = "检查更新失败，请稍后重试"
                    return@launch
                }
                if (compareVersion(latest.version, BuildConfig.VERSION_NAME) > 0) {
                    _updateUi.value = AppUpdateUi(
                        version = latest.version,
                        url = latest.url,
                        sizeBytes = latest.sizeBytes,
                    )
                } else if (!silent) {
                    _message.value = "当前已是最新版本"
                }
            } catch (_: Exception) {
                if (!silent) _message.value = "检查更新失败，请稍后重试"
            }
        }
    }

    fun downloadUpdate() {
        val current = _updateUi.value ?: return
        if (current.downloading) return
        val app = getApplication<Application>()
        val dest = File(File(app.filesDir, "apk").apply { mkdirs() }, "dxg_v${current.version}.apk")
        _updateUi.value = current.copy(
            downloading = true,
            progress = 0,
            readyPath = null,
            error = "",
        )
        viewModelScope.launch {
            try {
                val received = api.downloadAppApk(current.url, dest) { got, total ->
                    val pct = if (total != null && total > 0) {
                        ((got * 100 / total).toInt()).coerceIn(0, 100)
                    } else {
                        0
                    }
                    _updateUi.value = _updateUi.value?.copy(progress = pct)
                }
                if (current.sizeBytes > 0 && received != current.sizeBytes) {
                    dest.delete()
                    throw ApiException(-1, "安装包校验失败，请重新下载")
                }
                _updateUi.value = _updateUi.value?.copy(
                    downloading = false,
                    progress = 100,
                    readyPath = dest.absolutePath,
                    error = "",
                )
                installUpdate()
            } catch (e: Exception) {
                dest.delete()
                _updateUi.value = _updateUi.value?.copy(
                    downloading = false,
                    error = humanError(e),
                )
            }
        }
    }

    fun installUpdate() {
        val current = _updateUi.value ?: return
        val path = current.readyPath ?: return
        val app = getApplication<Application>()
        val apk = File(path)
        if (!apk.isFile) {
            _updateUi.value = current.copy(error = "安装包不存在，请重新下载")
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !app.packageManager.canRequestPackageInstalls()
        ) {
            _updateUi.value = current.copy(error = "请允许本应用安装未知应用，然后返回点击安装")
            runCatching {
                app.startActivity(
                    Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${app.packageName}"),
                    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
            return
        }
        runCatching {
            val uri = FileProvider.getUriForFile(app, "${app.packageName}.fileprovider", apk)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            app.startActivity(intent)
            _updateUi.value = current.copy(error = "")
        }.onFailure {
            _updateUi.value = current.copy(error = "无法打开系统安装器，请重试")
        }
    }

    fun dismissUpdate() {
        _updateUi.value = null
    }

    private fun compareVersion(a: String, b: String): Int {
        val left = a.split(".").map { it.toIntOrNull() ?: 0 }
        val right = b.split(".").map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(left.size, right.size)) {
            val l = left.getOrElse(i) { 0 }
            val r = right.getOrElse(i) { 0 }
            if (l != r) return l.compareTo(r)
        }
        return 0
    }

    fun humanError(e: Throwable): String = when (e) {
        is ApiException -> e.message?.ifBlank { "操作失败，请稍后重试" } ?: "操作失败，请稍后重试"
        else -> "网络异常，请稍后重试"
    }
}

package cn.starlive.nativeapp

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import cn.starlive.nativeapp.data.ApiClient
import cn.starlive.nativeapp.data.ApiException
import cn.starlive.nativeapp.data.AppPrefs
import cn.starlive.nativeapp.data.Room
import cn.starlive.nativeapp.data.SystemFeatures
import cn.starlive.nativeapp.data.User
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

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

    private val _features = MutableStateFlow(SystemFeatures())
    val features = _features.asStateFlow()

    val initialServer: String get() = prefs.serverUrl
    val lastAccount: String get() = prefs.lastAccount

    init {
        viewModelScope.launch { refreshFeaturesInternal() }
        viewModelScope.launch { boot() }
    }

    private suspend fun refreshFeaturesInternal() {
        val f = runCatching { api.systemFeatures() }.getOrNull() ?: return
        _features.value = f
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
                    return
                }
                // 网络失败但有缓存资料时先保留登录态；token 被 me() 清掉说明服务端明确失效。
                if (cached != null && prefs.token != null && api.serverUrl.isNotBlank()) {
                    _user.value = cached
                    _screen.value = AppScreen.Home
                    runCatching { refreshRoomsInternal() }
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
                _user.value = result.user
                _screen.value = AppScreen.Home
                _message.value = null
                refreshRoomsInternal()
            } catch (e: Exception) {
                _message.value = humanError(e)
            } finally {
                onDone()
            }
        }
    }

    fun openRegister() {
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
        if (newPassword.length < 6) {
            _message.value = "新密码至少 6 位"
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

    fun openWatch(roomId: String) {
        _screen.value = AppScreen.Watch(roomId)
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

    fun humanError(e: Throwable): String = when (e) {
        is ApiException -> e.message?.ifBlank { "操作失败，请稍后重试" } ?: "操作失败，请稍后重试"
        else -> "网络异常，请稍后重试"
    }
}

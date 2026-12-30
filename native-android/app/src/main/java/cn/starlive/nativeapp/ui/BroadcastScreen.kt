package cn.starlive.nativeapp.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cn.starlive.nativeapp.AppViewModel
import cn.starlive.nativeapp.beauty.BeautyState
import cn.starlive.nativeapp.data.Room
import cn.starlive.nativeapp.rtc.NativePublisher
import cn.starlive.nativeapp.rtc.RtcEnvironment
import kotlinx.coroutines.launch
import org.webrtc.SurfaceViewRenderer

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BroadcastScreen(vm: AppViewModel, roomIdHint: String?) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val currencyName by vm.currencyName.collectAsStateWithLifecycle()
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val beauty = remember { BeautyState.load(vm.prefs) }

    var beautyState by remember { mutableStateOf(beauty) }
    var myRooms by remember { mutableStateOf<List<Room>>(emptyList()) }
    var selectedRoom by remember { mutableStateOf<Room?>(null) }
    var loadingRooms by remember { mutableStateOf(true) }
    var setupError by remember { mutableStateOf("") }
    var createTitle by remember { mutableStateOf("我的直播") }
    var creating by remember { mutableStateOf(false) }

    var live by remember { mutableStateOf(false) }
    var connecting by remember { mutableStateOf(false) }
    var connection by remember { mutableStateOf("idle") }
    var liveError by remember { mutableStateOf("") }
    var panelOpen by remember { mutableStateOf(false) }
    var exitConfirm by remember { mutableStateOf(false) }
    var paidOpen by remember { mutableStateOf(false) }
    var paidEnabled by remember { mutableStateOf(false) }
    var paidPrice by remember { mutableStateOf("1") }
    var savingPaid by remember { mutableStateOf(false) }

    val publisher = remember {
        NativePublisher(
            context = context,
            api = vm.api,
            onConnection = { state -> mainHandler.post { connection = state } },
            onError = { message -> mainHandler.post { liveError = message } },
        )
    }

    val renderer = remember {
        RtcEnvironment.ensure(context)
        SurfaceViewRenderer(context).apply {
            init(RtcEnvironment.eglBase.eglBaseContext, null)
            setEnableHardwareScaler(true)
            setMirror(false)
        }
    }

    fun stopLive() {
        scope.launch {
            runCatching { publisher.stop() }
        }
        live = false
        connecting = false
        connection = "idle"
    }

    fun startLive() {
        if (live || connecting) return
        val room = selectedRoom
        if (room == null) {
            setupError = "请先选择或创建直播间"
            return
        }
        liveError = ""
        connecting = true
        connection = "connecting"
        scope.launch {
            try {
                val detail = vm.api.getRoom(room.id)
                selectedRoom = detail
                publisher.start(detail, renderer, beautyState.toConfig())
                publisher.setMirror(beautyState.mirror)
                live = true
                setupError = ""
            } catch (e: Exception) {
                liveError = vm.humanError(e)
                connection = "idle"
            } finally {
                connecting = false
            }
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { result ->
        if (result.values.all { it }) {
            startLive()
        } else {
            liveError = "需要摄像头和麦克风权限才能开播"
        }
    }

    fun requestStart() {
        val cameraOk = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        val audioOk = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (cameraOk && audioOk) startLive()
        else permissionLauncher.launch(arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO))
    }

    BackHandler(enabled = !panelOpen && !exitConfirm && !paidOpen) {
        if (live || connecting) exitConfirm = true else vm.goHome()
    }

    DisposableEffect(Unit) {
        onDispose {
            runCatching { publisher.stop() }
            runCatching { renderer.release() }
        }
    }

    LaunchedEffect(Unit) {
        try {
            val rooms = vm.api.myRooms()
            myRooms = rooms
            selectedRoom = rooms.firstOrNull { it.id == roomIdHint } ?: rooms.firstOrNull()
        } catch (e: Exception) {
            setupError = vm.humanError(e)
            if (e is cn.starlive.nativeapp.data.ApiException && e.code == 401) vm.logout()
        } finally {
            loadingRooms = false
        }
    }

    LaunchedEffect(beautyState) {
        vm.prefs.beautyJson = beautyState.toJson()
        publisher.updateBeautyConfig(beautyState.toConfig())
        publisher.setMirror(beautyState.mirror)
    }

    // 开播中：连房间消息（弹幕 / 在线人数 / 连麦与私密通话申请）
    var viewerCount by remember { mutableStateOf(0) }
    var chatLines by remember { mutableStateOf<List<String>>(emptyList()) }
    var micInfo by remember { mutableStateOf<cn.starlive.nativeapp.data.MicInfo?>(null) }
    var pvView by remember { mutableStateOf<cn.starlive.nativeapp.data.PvCallView?>(null) }
    var micPending by remember { mutableStateOf(0) }
    var pvPending by remember { mutableStateOf(0) }
    var chatSocket by remember { mutableStateOf<cn.starlive.nativeapp.data.RoomSocket?>(null) }
    var micOpen by remember { mutableStateOf(false) }
    var micBusy by remember { mutableStateOf(false) }
    var micError by remember { mutableStateOf("") }
    var pvOpen by remember { mutableStateOf(false) }
    var pvBusy by remember { mutableStateOf(false) }
    var pvError by remember { mutableStateOf("") }
    var pvCallVisible by remember { mutableStateOf(false) }
    var pvAutoOpenedCallId by remember { mutableStateOf("") }

    // 主播接通/挂断后立即刷新私密通话视图，不等 5 秒轮询
    fun refreshPvNow() {
        val rid = selectedRoom?.id ?: return
        scope.launch {
            runCatching { vm.api.pvList(rid) }.onSuccess {
                pvView = it
                pvPending = it.ownerPending.size
            }
        }
    }

    // 主播接通后自动进入通话页；同一通电话只自动打开一次（缩小后不反复弹回）
    val ownerActiveNow = pvView?.ownerActive
    LaunchedEffect(ownerActiveNow?.id) {
        if (ownerActiveNow == null) {
            pvCallVisible = false
            pvAutoOpenedCallId = ""
        } else if (ownerActiveNow.id != pvAutoOpenedCallId) {
            pvAutoOpenedCallId = ownerActiveNow.id
            pvCallVisible = true
            pvOpen = false
        }
    }

    // 主播这一路 pvo 流：复用直播的摄像头/麦克风轨道推第二路 WHIP
    LaunchedEffect(live, ownerActiveNow?.ownerWhipUrl) {
        val url = ownerActiveNow?.ownerWhipUrl
        if (live && !url.isNullOrBlank()) {
            runCatching { publisher.startSecondaryWithUrl(url) }
                .onFailure { vm.showMessage(it.message ?: "私密通话推流失败") }
        } else {
            runCatching { publisher.stopSecondary() }
        }
    }

    LaunchedEffect(live, selectedRoom?.id) {
        val roomId = selectedRoom?.id
        if (!live || roomId == null) return@LaunchedEffect
        val socket = cn.starlive.nativeapp.data.RoomSocket(
            serverUrl = vm.api.serverUrl,
            token = vm.prefs.token,
            roomId = roomId,
            viewerUserId = vm.user.value?.id,
            onConnected = {},
            onDanmaku = { d ->
                mainHandler.post { chatLines = (chatLines + "${d.name}：${d.content}").takeLast(3) }
            },
            onGift = { g ->
                mainHandler.post { chatLines = (chatLines + "礼物：${g.fromName} 送出 ${g.giftName} ×${g.count}").takeLast(3) }
            },
            onRedpacketMessage = {},
            onLotteryMessage = {},
            onPresence = { count -> mainHandler.post { viewerCount = count } },
            onRoomStatus = {},
            onKicked = {},
            onError = {},
            onMicUpdated = {},
            onPvUpdated = { mainHandler.post { refreshPvNow() } },
        )
        socket.connect()
        chatSocket = socket
        try {
            // 连麦/私密通话申请：每 5 秒拉一次（主播端看到待审批队列）
            while (true) {
                runCatching { vm.api.micList(roomId) }.onSuccess {
                    micInfo = it
                    micPending = it.pending.size
                }
                runCatching { vm.api.pvList(roomId) }.onSuccess {
                    pvView = it
                    pvPending = it.ownerPending.size
                }
                kotlinx.coroutines.delay(5000)
            }
        } finally {
            socket.close()
            chatSocket = null
        }
    }
    // 离开直播时停掉
    LaunchedEffect(live) {
        if (!live) {
            viewerCount = 0
            chatLines = emptyList()
            micPending = 0
            pvPending = 0
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black),
    ) {
        AndroidView(
            factory = { renderer },
            modifier = Modifier.fillMaxSize(),
        )

        // 顶部栏
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 6.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = {
                if (live || connecting) exitConfirm = true else vm.goHome()
            }) {
                Text("‹ 返回", color = Color.White)
            }
            Column(Modifier.weight(1f)) {
                Text(
                    text = selectedRoom?.title ?: "准备开播",
                    color = Color.White,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = if (live) {
                        val label = when (connection) {
                            "connected", "completed", "live" -> "直播中"
                            "failed" -> "连接失败"
                            "connecting", "checking" -> "连接中"
                            else -> "准备中"
                        }
                        "直播状态：$label" + if (viewerCount > 0) " · 👥 ${viewerCount} 人在看" else ""
                    } else if (connecting) "连接中…" else "准备开播",
                    color = Color(0xFF9CA3AF),
                    fontSize = 11.sp,
                )
            }
            if (live) {
                TextButton(onClick = {
                    paidEnabled = selectedRoom?.isPaid == true
                    paidPrice = (selectedRoom?.pricePerMinCoins ?: 1).coerceAtLeast(1).toString()
                    paidOpen = true
                }) {
                    Text("付费", color = Color(0xFFFBBF24), fontSize = 12.sp)
                }
                TextButton(onClick = { beautyState = beautyState.copy(mirror = !beautyState.mirror) }) {
                    Text(if (beautyState.mirror) "镜像开" else "镜像关", color = Color(0xFF93C5FD), fontSize = 12.sp)
                }
                TextButton(onClick = { panelOpen = true }) {
                    Text("美颜", color = Color(0xFF93C5FD))
                }
            }
        }

        // 中间错误/创建房间面板
        if (selectedRoom == null && !loadingRooms) {
            Surface(
                modifier = Modifier
                    .align(Alignment.Center)
                    .fillMaxWidth()
                    .padding(24.dp),
                shape = RoundedCornerShape(16.dp),
                color = Color(0xE6111827),
            ) {
                Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("创建直播间", color = AppText, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    Text("一个账号一个普通直播间；开播后观众可在首页看到。", color = AppMuted, fontSize = 11.sp)
                    OutlinedTextField(
                        value = createTitle,
                        onValueChange = { createTitle = it },
                        label = { Text("直播间标题") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (setupError.isNotBlank()) Text(setupError, color = Color(0xFFFF8A8A), fontSize = 12.sp)
                    Button(
                        onClick = {
                            val title = createTitle.trim()
                            if (title.isNotBlank() && !creating) {
                                creating = true
                                scope.launch {
                                    try {
                                        val created = vm.api.createRoom(title)
                                        selectedRoom = created
                                        myRooms = listOf(created)
                                        setupError = ""
                                    } catch (e: Exception) {
                                        setupError = vm.humanError(e)
                                    } finally {
                                        creating = false
                                    }
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                        enabled = !creating,
                    ) {
                        Text(if (creating) "创建中…" else "创建", color = Color.White)
                    }
                }
            }
        }

        if (selectedRoom != null && myRooms.size > 1 && !live && !connecting) {
            Surface(
                modifier = Modifier
                    .align(Alignment.Center)
                    .fillMaxWidth()
                    .padding(24.dp),
                shape = RoundedCornerShape(16.dp),
                color = Color(0xE6111827),
            ) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("选择直播间", color = AppText, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                    myRooms.take(5).forEach { room ->
                        TextButton(onClick = { selectedRoom = room }) {
                            Text(
                                text = (if (room.id == selectedRoom?.id) "● " else "○ ") + room.title,
                                color = if (room.id == selectedRoom?.id) BrandBlue else AppText,
                            )
                        }
                    }
                }
            }
        }

        // 底部操作
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .background(Color(0x99000000))
                .padding(horizontal = 16.dp, vertical = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            if (liveError.isNotBlank()) {
                Text(liveError, color = Color(0xFFFF8A8A), fontSize = 12.sp, modifier = Modifier.padding(bottom = 8.dp))
            }
            if (setupError.isNotBlank() && selectedRoom != null) {
                Text(setupError, color = Color(0xFFFF8A8A), fontSize = 12.sp, modifier = Modifier.padding(bottom = 8.dp))
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (live) {
                    Button(
                        onClick = { panelOpen = true },
                        modifier = Modifier.weight(1f),
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1E3A8A)),
                    ) { Text("🎨 美颜 / 妆效 / 滤镜", color = Color.White) }
                    Button(
                        onClick = {
                            stopLive()
                        },
                        modifier = Modifier.weight(1f),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                    ) { Text("结束直播", color = Color.White) }
                } else {
                    Button(
                        onClick = { requestStart() },
                        modifier = Modifier.fillMaxWidth().height(50.dp),
                        enabled = selectedRoom != null && !connecting && !creating,
                        colors = ButtonDefaults.buttonColors(containerColor = BrandRed),
                    ) {
                        if (connecting) {
                            CircularProgressIndicator(
                                modifier = Modifier.width(20.dp).height(20.dp),
                                color = Color.White,
                                strokeWidth = 2.dp,
                            )
                            Spacer(Modifier.width(8.dp))
                            Text("连接中…", color = Color.White)
                        } else {
                            Text("开始直播", color = Color.White, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }
            if (loadingRooms) {
                Text("加载我的直播间…", color = AppMuted, fontSize = 11.sp, modifier = Modifier.padding(top = 8.dp))
            }
            // 开播中：最近弹幕 / 礼物 + 待处理申请
            if (live) {
                if (chatLines.isNotEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 8.dp)
                            .background(Color(0x66000000), RoundedCornerShape(10.dp))
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        chatLines.forEach { line ->
                            Text(line, color = Color(0xFFCBD5E1), fontSize = 12.sp, maxLines = 1)
                        }
                    }
                }
                if (micPending > 0 || pvPending > 0) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (micPending > 0) {
                            Text(
                                "🎙️ $micPending 人申请连麦",
                                color = Color(0xFFFBBF24),
                                fontSize = 12.sp,
                                modifier = Modifier
                                    .background(Color(0x66000000), RoundedCornerShape(8.dp))
                                    .padding(horizontal = 8.dp, vertical = 4.dp)
                                    .clickable { micOpen = true },
                            )
                        }
                        if (pvPending > 0) {
                            Text(
                                "📞 $pvPending 个私密通话申请",
                                color = Color(0xFFFBBF24),
                                fontSize = 12.sp,
                                modifier = Modifier
                                    .background(Color(0x66000000), RoundedCornerShape(8.dp))
                                    .padding(horizontal = 8.dp, vertical = 4.dp)
                                    .clickable { pvOpen = true },
                            )
                        }
                    }
                }
            }
        }
    }

    if (panelOpen) {
        ModalBottomSheet(
            onDismissRequest = { panelOpen = false },
            containerColor = AppSurface,
        ) {
            BeautyPanel(
                state = beautyState,
                onChange = { beautyState = it },
                onClose = { panelOpen = false },
            )
        }
    }

    if (paidOpen) {
        AlertDialog(
            onDismissRequest = { if (!savingPaid) paidOpen = false },
            title = { Text("付费直播设置") },
            text = {
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("开启付费观看", color = AppText, modifier = Modifier.weight(1f))
                        Switch(checked = paidEnabled, onCheckedChange = { paidEnabled = it })
                    }
                    Text(
                        text = "观众可免费试看（以站点试看配置为准），之后按每分钟扣费；余额不足会暂停播放。",
                        color = AppMuted,
                        fontSize = 11.sp,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                    OutlinedTextField(
                        value = paidPrice,
                        onValueChange = { paidPrice = it.filter { ch -> ch.isDigit() }.take(4) },
                        label = { Text("每分钟价格（$currencyName）") },
                        singleLine = true,
                        enabled = paidEnabled,
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    if (savingPaid) return@TextButton
                    val price = paidPrice.toIntOrNull()
                    if (paidEnabled && (price == null || price !in 1..1000)) {
                        vm.showMessage("付费价格需在 1-1000 $currencyName/分钟之间")
                        return@TextButton
                    }
                    val room = selectedRoom ?: return@TextButton
                    savingPaid = true
                    scope.launch {
                        try {
                            vm.api.setPaidRoom(room.id, paidEnabled, if (paidEnabled) price ?: 1 else 0)
                            selectedRoom = room.copy(
                                isPaid = paidEnabled,
                                pricePerMinCoins = if (paidEnabled) price ?: 1 else 0,
                            )
                            vm.showMessage(if (paidEnabled) "已开启付费直播：${price ?: 1} $currencyName/分钟" else "已关闭付费直播")
                            paidOpen = false
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            savingPaid = false
                        }
                    }
                }) {
                    Text(if (savingPaid) "保存中…" else "保存", color = BrandBlue)
                }
            },
            dismissButton = {
                TextButton(onClick = { if (!savingPaid) paidOpen = false }) {
                    Text("取消", color = AppMuted)
                }
            },
        )
    }

    if (exitConfirm) {
        AlertDialog(
            onDismissRequest = { exitConfirm = false },
            title = { Text("结束当前直播？") },
            text = { Text("结束直播后需要重新开播，观众也会离开。") },
            confirmButton = {
                TextButton(onClick = {
                    exitConfirm = false
                    stopLive()
                    vm.goHome()
                }) { Text("结束并返回", color = BrandRed) }
            },
            dismissButton = {
                TextButton(onClick = { exitConfirm = false }) { Text("继续直播") }
            },
        )
    }

    // 开播中：处理连麦 / 私密通话申请（与观看页共用同一套面板）
    if (micOpen) {
        MicPanel(
            roomType = "normal",
            info = micInfo,
            isOwner = true,
            busy = micBusy,
            error = micError,
            onDismiss = { if (!micBusy) micOpen = false },
            onApply = {},
            onEnd = { appId ->
                if (!micBusy) {
                    micBusy = true
                    scope.launch {
                        try {
                            vm.api.micEnd(appId)
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            micBusy = false
                        }
                    }
                }
            },
            onApprove = { appId, ok ->
                if (!micBusy) {
                    micBusy = true
                    scope.launch {
                        try {
                            vm.api.micApprove(appId, ok)
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            micBusy = false
                        }
                    }
                }
            },
        )
    }

    if (pvOpen) {
        PvPanel(
            view = pvView,
            isOwner = true,
            roomType = "normal",
            busy = pvBusy,
            error = pvError,
            onDismiss = { if (!pvBusy) pvOpen = false },
            onApply = {},
            onApprove = { callId, ok ->
                if (!pvBusy) {
                    pvBusy = true
                    scope.launch {
                        try {
                            if (ok) vm.api.pvApprove(callId) else vm.api.pvReject(callId)
                            refreshPvNow()
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            pvBusy = false
                        }
                    }
                }
            },
            onEnd = { callId ->
                if (!pvBusy) {
                    pvBusy = true
                    scope.launch {
                        try {
                            vm.api.pvEnd(callId)
                        } catch (e: Exception) {
                            vm.showMessage(vm.humanError(e))
                        } finally {
                            pvBusy = false
                        }
                    }
                }
            },
            onOpenCall = {
                pvOpen = false
                pvCallVisible = true
            },
        )
    }

    // 主播把通话页缩小后：留一条可见的「返回通话 / 挂断」状态条，避免找不到通话入口
    if (!pvCallVisible) {
        val active = pvView?.ownerActive
        if (active != null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.BottomCenter) {
                Row(
                    modifier = Modifier
                        .padding(bottom = 92.dp)
                        .background(Color(0xCC0B0F17), RoundedCornerShape(24.dp))
                        .padding(horizontal = 12.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "📞 通话中 · ${active.userName}",
                        color = Color(0xFFFBBF24),
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.width(150.dp),
                    )
                    TextButton(onClick = {
                        pvOpen = false
                        pvCallVisible = true
                    }) { Text("返回通话", color = Color.White, fontSize = 12.sp) }
                    TextButton(
                        onClick = {
                            if (!pvBusy) {
                                pvBusy = true
                                scope.launch {
                                    try {
                                        vm.api.pvEnd(active.id)
                                        refreshPvNow()
                                    } catch (e: Exception) {
                                        vm.showMessage(vm.humanError(e))
                                    } finally {
                                        pvBusy = false
                                    }
                                }
                            }
                        },
                        enabled = !pvBusy,
                    ) { Text("挂断", color = Color(0xFFFF8A8A), fontSize = 12.sp) }
                }
            }
        }
    }

    // 主播私密通话全屏页：复用直播 publisher（不再打开摄像头）；缩小只隐藏界面不断推流
    val callOwner = pvView?.ownerActive
    if (callOwner != null && pvView != null) {
        CallScreen(
            vm = vm,
            view = pvView!!,
            isOwner = true,
            onHangup = {
                pvCallVisible = false
                refreshPvNow()
            },
            onMinimize = { pvCallVisible = false },
            sharedPublisher = publisher,
            minimized = !pvCallVisible,
        )
    }
}

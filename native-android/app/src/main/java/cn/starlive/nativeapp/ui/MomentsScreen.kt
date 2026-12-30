package cn.starlive.nativeapp.ui

import androidx.activity.compose.BackHandler
import android.net.Uri
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.starlive.nativeapp.AppViewModel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun MomentsScreen(vm: AppViewModel) {
    val scope = rememberCoroutineScope()
    var tab by remember { mutableStateOf("feed") }
    var items by remember { mutableStateOf<JSONArray>(JSONArray()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf("") }
    var refreshSeq by remember { mutableIntStateOf(0) }
    var composeOpen by remember { mutableStateOf(false) }
    var titleText by remember { mutableStateOf("") }
    var contentText by remember { mutableStateOf("") }
    var posting by remember { mutableStateOf(false) }
    var likingId by remember { mutableStateOf("") }
    var imagePick by remember { mutableStateOf<List<String>>(emptyList()) }
    var uploading by remember { mutableStateOf(false) }
    var expandedId by remember { mutableStateOf("") }
    var comments by remember { mutableStateOf<JSONArray>(JSONArray()) }
    var commentLoading by remember { mutableStateOf(false) }
    var commentText by remember { mutableStateOf("") }
    var commentSending by remember { mutableStateOf(false) }
    var page by remember { mutableIntStateOf(1) }
    var hasMore by remember { mutableStateOf(false) }
    var reportTarget by remember { mutableStateOf<Pair<String, String>?>(null) }
    var reportReason by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<String?>(null) }
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val imagePicker = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.GetContent(),
    ) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        uploading = true
        scope.launch {
            try {
                val bytes = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    ctx.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: ByteArray(0)
                }
                if (bytes.isEmpty()) {
                    vm.showMessage("图片为空，请重新选择")
                } else if (bytes.size > 8 * 1024 * 1024) {
                    vm.showMessage("图片超过 8MB，请换一张")
                } else {
                    val url = vm.api.uploadMomentImage(bytes, "image/jpeg")
                    if (url.isNotBlank()) imagePick = imagePick + url
                }
            } catch (e: Exception) {
                vm.showMessage(vm.humanError(e))
            } finally {
                uploading = false
            }
        }
    }

    BackHandler { vm.goHome() }

    LaunchedEffect(tab, refreshSeq) {
        loading = true
        error = ""
        page = 1
        try {
            val root = if (tab == "feed") vm.api.momentsFeed(1) else vm.api.momentsMine(1)
            items = root.optJSONArray("items") ?: JSONArray()
            hasMore = root.optBoolean("hasMore", false)
            page = root.optInt("page", 1).let { if (it > 0) it else 1 }
        } catch (e: Exception) {
            items = JSONArray()
            hasMore = false
            error = vm.humanError(e)
        } finally {
            loading = false
        }
    }

    fun loadPage(n: Int, append: Boolean) {
        scope.launch {
            try {
                val root = if (tab == "feed") vm.api.momentsFeed(n) else vm.api.momentsMine(n)
                val newItems = root.optJSONArray("items") ?: JSONArray()
                if (append) {
                    val merged = JSONArray()
                    for (i in 0 until items.length()) merged.put(items.opt(i))
                    for (i in 0 until newItems.length()) merged.put(newItems.opt(i))
                    items = merged
                } else {
                    items = newItems
                }
                hasMore = root.optBoolean("hasMore", false)
                page = n
            } catch (e: Exception) {
                vm.showMessage(vm.humanError(e))
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = { vm.goHome() }) {
                Text("‹ 返回", color = AppText)
            }
            Text("瓜友圈", color = AppText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            TextButton(onClick = { refreshSeq++ }) {
                Text("刷新", color = BrandBlue, fontSize = 12.sp)
            }
            TextButton(onClick = {
                titleText = ""
                contentText = ""
                imagePick = emptyList()
                composeOpen = true
            }) {
                Text("发布", color = BrandRed, fontSize = 12.sp)
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            listOf("feed" to "广场", "mine" to "我的动态").forEach { (key, label) ->
                FilterChip(
                    selected = tab == key,
                    onClick = { tab = key },
                    label = { Text(label, fontSize = 12.sp) },
                    colors = FilterChipDefaults.filterChipColors(
                        selectedContainerColor = BrandRed,
                        selectedLabelColor = Color.White,
                    ),
                )
            }
        }

        if (loading) {
            Box(modifier = Modifier.fillMaxWidth().padding(top = 40.dp), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = BrandRed, strokeWidth = 2.dp)
            }
        } else if (error.isNotBlank()) {
            Text(error, color = Color(0xFFFF8A8A), fontSize = 13.sp, modifier = Modifier.padding(top = 24.dp))
        } else if (items.length() == 0) {
            Text(
                text = if (tab == "feed") "广场暂时没有动态，发布一条试试" else "还没有发布过动态",
                color = AppMuted,
                fontSize = 13.sp,
                modifier = Modifier.padding(top = 24.dp),
            )
        } else {
            for (i in 0 until items.length()) {
                val post = items.optJSONObject(i) ?: continue
                val id = post.optString("id")
                val status = post.optString("status")
                val liked = post.optBoolean("liked", false)
                val likeCount = post.optInt("likeCount", 0)
                val author = post.optJSONObject("author") ?: JSONObject()
                Surface(
                    modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                    color = AppSurface,
                    shape = RoundedCornerShape(16.dp),
                ) {
                    Column(Modifier.fillMaxWidth().padding(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                text = post.optString("title", "动态"),
                                color = AppText,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.weight(1f),
                            )
                            if (status != "approved") {
                                Text(
                                    text = if (status == "pending") "待审核" else "已驳回",
                                    color = Color(0xFFFBBF24),
                                    fontSize = 11.sp,
                                )
                            }
                        }
                        Text(
                            text = "${author.optString("name", "用户")} · ${formatMomentTime(post.optLong("createdAt", 0L))}",
                            color = AppMuted,
                            fontSize = 11.sp,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                        val content = post.optString("content")
                        if (content.isNotBlank()) {
                            Text(content, color = AppText, fontSize = 13.sp, lineHeight = 19.sp, modifier = Modifier.padding(top = 6.dp))
                        }
                        // 配图
                        val images = post.optJSONArray("images")
                        if (images != null && images.length() > 0) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                for (imgIdx in 0 until minOf(images.length(), 3)) {
                                    val raw = images.optString(imgIdx)
                                    val url = if (raw.startsWith("/")) vm.api.serverUrl.trimEnd('/') + raw else raw
                                    MomentImage(url)
                                }
                                if (images.length() > 3) {
                                    Text("+${images.length() - 3}", color = AppMuted, fontSize = 11.sp, modifier = Modifier.align(Alignment.CenterVertically))
                                }
                            }
                        }
                        val reject = post.optString("rejectReason")
                        if (status == "rejected" && reject.isNotBlank()) {
                            Text("驳回原因：$reject", color = Color(0xFFFF8A8A), fontSize = 11.sp, modifier = Modifier.padding(top = 4.dp))
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (status == "approved") {
                                TextButton(
                                    onClick = {
                                        if (likingId.isBlank()) {
                                            likingId = id
                                            scope.launch {
                                                try {
                                                    vm.api.toggleMomentLike(id)
                                                    refreshSeq++
                                                } catch (e: Exception) {
                                                    vm.showMessage(vm.humanError(e))
                                                } finally {
                                                    likingId = ""
                                                }
                                            }
                                        }
                                    },
                                    enabled = likingId.isBlank(),
                                ) {
                                    Text(
                                        text = (if (liked) "❤️ " else "🤍 ") + likeCount,
                                        color = if (liked) BrandRed else AppMuted,
                                        fontSize = 12.sp,
                                    )
                                }
                                TextButton(onClick = {
                                    if (expandedId == id) {
                                        expandedId = ""
                                    } else {
                                        expandedId = id
                                        comments = JSONArray()
                                        commentLoading = true
                                        scope.launch {
                                            comments = runCatching { vm.api.momentsComments(id) }.getOrDefault(JSONArray())
                                            commentLoading = false
                                        }
                                    }
                                }) {
                                    Text("💬 ${post.optInt("commentCount", 0)}", color = AppMuted, fontSize = 12.sp)
                                }
                                TextButton(onClick = { reportTarget = "post" to id }) {
                                    Text("举报", color = AppMuted, fontSize = 11.sp)
                                }
                            }
                            if (status != "approved" && status != "pending") {
                                TextButton(onClick = { deleteTarget = id }) {
                                    Text("删除", color = Color(0xFFFF8A8A), fontSize = 11.sp)
                                }
                            }
                        }

                        // 评论区
                        if (expandedId == id) {
                            Column(modifier = Modifier.fillMaxWidth().padding(top = 4.dp)) {
                                if (commentLoading) {
                                    Text("评论加载中…", color = AppMuted, fontSize = 11.sp)
                                } else if (comments.length() == 0) {
                                    Text("还没有评论", color = AppMuted, fontSize = 11.sp)
                                } else {
                                    for (ci in 0 until comments.length()) {
                                        val c = comments.optJSONObject(ci) ?: continue
                                        val ca = c.optJSONObject("author") ?: JSONObject()
                                        Row(
                                            modifier = Modifier.fillMaxWidth().padding(vertical = 3.dp),
                                            verticalAlignment = Alignment.Top,
                                        ) {
                                            Column(Modifier.weight(1f)) {
                                                Text(
                                                    "${ca.optString("name", "用户")} · ${formatMomentTime(c.optLong("createdAt", 0L))}",
                                                    color = AppMuted,
                                                    fontSize = 10.sp,
                                                )
                                                Text(c.optString("content"), color = AppText, fontSize = 12.sp)
                                            }
                                            if (c.optString("userId") == vm.user.value?.id) {
                                                TextButton(onClick = {
                                                    scope.launch {
                                                        runCatching { vm.api.deleteMomentComment(c.optString("id")) }
                                                        expandedId = ""
                                                        refreshSeq++
                                                    }
                                                }) { Text("删除", color = Color(0xFFFF8A8A), fontSize = 10.sp) }
                                            }
                                        }
                                    }
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    OutlinedTextField(
                                        value = commentText,
                                        onValueChange = { commentText = it.take(500) },
                                        placeholder = { Text("写下你的评论…", fontSize = 12.sp) },
                                        singleLine = true,
                                        modifier = Modifier.weight(1f),
                                    )
                                    TextButton(
                                        onClick = {
                                            if (commentSending || commentText.isBlank()) return@TextButton
                                            commentSending = true
                                            scope.launch {
                                                try {
                                                    vm.api.addMomentComment(id, commentText.trim())
                                                    commentText = ""
                                                    comments = runCatching { vm.api.momentsComments(id) }.getOrDefault(JSONArray())
                                                    refreshSeq++
                                                } catch (e: Exception) {
                                                    vm.showMessage(vm.humanError(e))
                                                } finally {
                                                    commentSending = false
                                                }
                                            }
                                        },
                                        enabled = !commentSending && commentText.isNotBlank(),
                                    ) { Text(if (commentSending) "发送中" else "评论", color = BrandBlue, fontSize = 12.sp) }
                                }
                            }
                        }
                    }
                }
            }
            if (hasMore) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    horizontalArrangement = Arrangement.Center,
                ) {
                    TextButton(onClick = { loadPage(page + 1, append = true) }) {
                        Text("加载更多", color = BrandBlue, fontSize = 12.sp)
                    }
                }
            }
        }
        Spacer(Modifier.height(30.dp))
    }

    if (composeOpen) {
        AlertDialog(
            onDismissRequest = { if (!posting) composeOpen = false },
            title = { Text("发布动态") },
            text = {
                Column {
                    OutlinedTextField(
                        value = titleText,
                        onValueChange = { titleText = it.take(60) },
                        label = { Text("标题") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = contentText,
                        onValueChange = { contentText = it.take(2000) },
                        label = { Text("正文") },
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp).height(150.dp),
                    )
                    Text(
                        text = "发布后进入待审核，审核通过后才会出现在广场。",
                        color = AppMuted,
                        fontSize = 11.sp,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                    // 配图：上传后显示缩略图，可移除
                    if (imagePick.isNotEmpty()) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            imagePick.forEach { url ->
                                Box(modifier = Modifier.padding(end = 4.dp)) {
                                    MomentImage(url, size = 64)
                                    TextButton(
                                        onClick = { imagePick = imagePick - url },
                                        modifier = Modifier.align(Alignment.TopEnd),
                                    ) { Text("✕", color = Color(0xFFFF8A8A), fontSize = 11.sp) }
                                }
                            }
                        }
                    }
                    TextButton(
                        onClick = { if (!uploading && imagePick.size < 9) imagePicker.launch("image/*") },
                        enabled = !uploading && imagePick.size < 9,
                    ) {
                        Text(
                            if (uploading) "上传中…" else if (imagePick.isEmpty()) "添加图片" else "添加图片（${imagePick.size}/9）",
                            color = BrandBlue,
                            fontSize = 12.sp,
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        if (posting) return@TextButton
                        if (titleText.isBlank() || contentText.isBlank()) {
                            vm.showMessage("请填写标题和正文")
                            return@TextButton
                        }
                        posting = true
                        scope.launch {
                            try {
                                vm.api.createMomentPost(titleText.trim(), contentText.trim(), imagePick)
                                vm.showMessage("已提交审核")
                                composeOpen = false
                                titleText = ""
                                contentText = ""
                                imagePick = emptyList()
                                tab = "mine"
                                refreshSeq++
                            } catch (e: Exception) {
                                vm.showMessage(vm.humanError(e))
                            } finally {
                                posting = false
                            }
                        }
                    },
                ) {
                    Text(if (posting) "提交中…" else "发布", color = BrandBlue)
                }
            },
            dismissButton = {
                TextButton(onClick = { if (!posting) composeOpen = false }) {
                    Text("取消", color = AppMuted)
                }
            },
        )
    }

    // 举报弹窗
    reportTarget?.let { (kind, id) ->
        AlertDialog(
            onDismissRequest = { if (reportReason.isBlank()) reportTarget = null },
            title = { Text("举报") },
            text = {
                Column {
                    OutlinedTextField(
                        value = reportReason,
                        onValueChange = { reportReason = it.take(200) },
                        label = { Text("举报原因") },
                        placeholder = { Text("请填写举报原因") },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        if (reportReason.isBlank()) return@TextButton
                        val reason = reportReason.trim()
                        reportTarget = null
                        reportReason = ""
                        scope.launch {
                            try {
                                if (kind == "post") vm.api.reportMomentPost(id, reason)
                                else vm.api.reportMomentComment(id, reason)
                                vm.showMessage("已提交举报")
                            } catch (e: Exception) {
                                vm.showMessage(vm.humanError(e))
                            }
                        }
                    },
                ) { Text("提交", color = BrandBlue) }
            },
            dismissButton = {
                TextButton(onClick = { reportTarget = null; reportReason = "" }) { Text("取消", color = AppMuted) }
            },
        )
    }

    // 删除动态确认
    deleteTarget?.let { id ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("删除动态") },
            text = { Text("确定要删除这条动态？") },
            confirmButton = {
                TextButton(
                    onClick = {
                        deleteTarget = null
                        scope.launch {
                            try {
                                vm.api.deleteMomentPost(id)
                                vm.showMessage("已删除")
                                refreshSeq++
                            } catch (e: Exception) {
                                vm.showMessage(vm.humanError(e))
                            }
                        }
                    },
                ) { Text("删除", color = Color(0xFFFF8A8A)) }
            },
            dismissButton = {
                TextButton(onClick = { deleteTarget = null }) { Text("取消", color = AppMuted) }
            },
        )
    }
}

@Composable
private fun MomentImage(url: String, size: Int = 72) {
    var bitmap by remember(url) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    LaunchedEffect(url) {
        bitmap = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            runCatching {
                val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
                conn.connectTimeout = 5000
                conn.readTimeout = 8000
                conn.inputStream.use {
                    android.graphics.BitmapFactory.decodeStream(it)?.asImageBitmap()
                }
            }.getOrNull()
        }
    }
    val bmp = bitmap
    if (bmp != null) {
        androidx.compose.foundation.Image(
            bitmap = bmp,
            contentDescription = "动态图片",
            modifier = Modifier.width(size.dp).height(size.dp),
            contentScale = androidx.compose.ui.layout.ContentScale.Crop,
        )
    } else {
        Box(
            modifier = Modifier
                .width(size.dp)
                .height(size.dp)
                .background(Color(0xFF1E293B), RoundedCornerShape(8.dp)),
            contentAlignment = Alignment.Center,
        ) { Text("🖼", fontSize = 20.sp) }
    }
}

private fun formatMomentTime(ms: Long): String {
    if (ms <= 0L) return ""
    return SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(ms))
}


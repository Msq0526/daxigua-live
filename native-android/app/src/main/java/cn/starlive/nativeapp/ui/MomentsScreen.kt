package cn.starlive.nativeapp.ui

import androidx.activity.compose.BackHandler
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

    BackHandler { vm.goHome() }

    LaunchedEffect(tab, refreshSeq) {
        loading = true
        error = ""
        try {
            val root = if (tab == "feed") vm.api.momentsFeed() else vm.api.momentsMine()
            items = root.optJSONArray("items") ?: JSONArray()
        } catch (e: Exception) {
            items = JSONArray()
            error = vm.humanError(e)
        } finally {
            loading = false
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
                            }
                            Text("💬 ${post.optInt("commentCount", 0)}", color = AppMuted, fontSize = 12.sp, modifier = Modifier.padding(start = 8.dp))
                        }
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
                        text = "发布后进入待审核，审核通过后才会出现在广场。图片上传后续补。",
                        color = AppMuted,
                        fontSize = 11.sp,
                        modifier = Modifier.padding(top = 6.dp),
                    )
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
                                vm.api.createMomentPost(titleText.trim(), contentText.trim())
                                vm.showMessage("已提交审核")
                                composeOpen = false
                                titleText = ""
                                contentText = ""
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
}

private fun formatMomentTime(ms: Long): String {
    if (ms <= 0L) return ""
    return SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(ms))
}

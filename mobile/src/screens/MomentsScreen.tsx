import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as ImagePicker from "expo-image-picker";
import {
  momentsApi,
  type MomentComment,
  type MomentPost,
} from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { absoluteUrl } from "../config";

const MAX_IMAGES = 9;
const MAX_TITLE_LEN = 100;
const MAX_CONTENT_LEN = 2000;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : "操作失败，请稍后重试";
}

function fmtTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = Date.now();
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return "刚刚";
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function titleOfPost(p: MomentPost): string {
  const t = String(p.title ?? "").trim();
  if (t) return t;
  const first = String(p.content ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (first) return first.length > 50 ? `${first.slice(0, 50)}…` : first;
  return p.images.length > 0 ? "图片动态" : "无标题";
}

function excerptOfPost(p: MomentPost): string {
  const text = String(p.content ?? "").trim().replace(/\s+/g, " ");
  if (!text) return "";
  return text.length > 150 ? `${text.slice(0, 150)}…` : text;
}

function errorAlert(title: string, e: unknown) {
  Alert.alert(title, errMsg(e));
}

/* ---------------- 评论区 ---------------- */

function CommentSection({
  post,
  onCountChange,
  onReportComment,
}: {
  post: MomentPost;
  onCountChange: (delta: number) => void;
  onReportComment: (commentId: string) => void;
}) {
  const { user } = useAuth();
  const [comments, setComments] = useState<MomentComment[]>([]);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const r = await momentsApi.comments(post.id);
      setComments(Array.isArray(r.items) ? r.items : []);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [post.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    setError("");
    try {
      await momentsApi.addComment(post.id, text.trim());
      setText("");
      await load();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSending(false);
    }
  };

  const remove = (c: MomentComment) => {
    Alert.alert("删除评论", "确定删除这条评论？", [
      { text: "取消", style: "cancel" },
      {
        text: "删除",
        style: "destructive",
        onPress: () => {
          void (async () => {
            try {
              await momentsApi.deleteComment(c.id);
              setComments((list) => list.filter((x) => x.id !== c.id));
              onCountChange(-1);
            } catch (e) {
              errorAlert("删除失败", e);
            }
          })();
        },
      },
    ]);
  };

  return (
    <View style={styles.commentBox}>
      {loading && comments.length === 0 ? (
        <Text style={styles.mutedSmall}>评论加载中…</Text>
      ) : null}
      {comments.map((c) => (
        <View key={c.id} style={styles.commentRow}>
          <View style={styles.commentAvatar}>
            {c.author.avatarUrl ? (
              <Image source={{ uri: absoluteUrl(c.author.avatarUrl) }} style={styles.avatarImg} />
            ) : (
              <Text style={styles.avatarLetter}>{c.author.name?.[0] ?? "U"}</Text>
            )}
          </View>
          <View style={styles.commentMain}>
            <Text style={styles.commentMeta}>
              {c.author.name} · {fmtTime(c.createdAt)}
              {c.status === "pending" ? " · 待展示" : c.status === "rejected" ? " · 未通过" : ""}
            </Text>
            <Text style={styles.commentText}>{c.content}</Text>
          </View>
          {c.author.id === user?.id ? (
            <Pressable hitSlop={8} onPress={() => remove(c)}>
              <Text style={styles.dangerLink}>删除</Text>
            </Pressable>
          ) : (
            <Pressable hitSlop={8} onPress={() => onReportComment(c.id)}>
              <Text style={styles.mutedLink}>举报</Text>
            </Pressable>
          )}
        </View>
      ))}
      {!loading && comments.length === 0 ? (
        <Text style={styles.mutedSmall}>还没有评论</Text>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {post.status === "approved" ? (
        <View style={styles.commentInputRow}>
          <TextInput
            style={styles.commentInput}
            value={text}
            maxLength={300}
            placeholder="写下你的评论…"
            placeholderTextColor="#64748b"
            onChangeText={setText}
          />
          <Pressable
            style={[styles.commentSend, (!text.trim() || sending) && styles.btnDisabled]}
            disabled={!text.trim() || sending}
            onPress={() => void submit()}
          >
            <Text style={styles.commentSendText}>{sending ? "发送中" : "评论"}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/* ---------------- 单条动态 ---------------- */

function MomentRow({
  post,
  isMine,
  expanded,
  onToggle,
  onChanged,
  onDeleted,
  onReportPost,
  onReportComment,
}: {
  post: MomentPost;
  isMine: boolean;
  expanded: boolean;
  onToggle: () => void;
  onChanged: (p: MomentPost) => void;
  onDeleted: (id: string) => void;
  onReportPost: (id: string) => void;
  onReportComment: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [commentCount, setCommentCount] = useState(post.commentCount);
  const [error, setError] = useState("");

  useEffect(() => setCommentCount(post.commentCount), [post.commentCount]);

  const toggleLike = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const r = await momentsApi.toggleLike(post.id);
      onChanged({ ...post, liked: r.liked, likeCount: r.likes });
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = () => {
    Alert.alert("删除动态", "确定删除这条动态？", [
      { text: "取消", style: "cancel" },
      {
        text: "删除",
        style: "destructive",
        onPress: () => {
          void (async () => {
            try {
              await momentsApi.deletePost(post.id);
              onDeleted(post.id);
            } catch (e) {
              errorAlert("删除失败", e);
            }
          })();
        },
      },
    ]);
  };

  const title = titleOfPost(post);
  const excerpt = excerptOfPost(post);
  const statusText =
    post.status === "pending" ? "待展示" : post.status === "rejected" ? "未通过" : "";

  return (
    <View style={styles.card}>
      <Pressable onPress={onToggle}>
        <View style={styles.rowTitleLine}>
          <Text style={styles.rowTitle}>{title}</Text>
          {statusText ? (
            <Text style={[styles.statusBadge, post.status === "rejected" && styles.statusBad]}>
              {statusText}
            </Text>
          ) : null}
        </View>
        {!expanded && excerpt ? (
          <Text style={styles.excerpt} numberOfLines={2}>
            {excerpt}
          </Text>
        ) : null}
        {!expanded && post.images.length > 0 ? (
          <View style={styles.thumbRow}>
            {post.images.slice(0, 3).map((url) => (
              <Image key={url} source={{ uri: absoluteUrl(url) }} style={styles.thumb} />
            ))}
            {post.images.length > 3 ? (
              <Text style={styles.mutedSmall}>+{post.images.length - 3}</Text>
            ) : null}
          </View>
        ) : null}
      </Pressable>

      <View style={styles.metaRow}>
        <Text style={styles.metaText} numberOfLines={1}>
          {post.author.name} · {fmtTime(post.createdAt)}
        </Text>
        {post.status === "approved" ? (
          <>
            <Pressable hitSlop={8} disabled={busy} onPress={() => void toggleLike()}>
              <Text style={[styles.metaAction, post.liked && styles.metaActionActive]}>
                {post.liked ? "已赞" : "赞"}
                {post.likeCount > 0 ? ` ${post.likeCount}` : ""}
              </Text>
            </Pressable>
            <Pressable hitSlop={8} onPress={onToggle}>
              <Text style={styles.metaAction}>
                评论{commentCount > 0 ? ` ${commentCount}` : ""}
              </Text>
            </Pressable>
          </>
        ) : null}
        <View style={{ flex: 1 }} />
        {isMine ? (
          <Pressable hitSlop={8} onPress={remove}>
            <Text style={styles.dangerLink}>删除</Text>
          </Pressable>
        ) : post.status === "approved" ? (
          <Pressable hitSlop={8} onPress={() => onReportPost(post.id)}>
            <Text style={styles.mutedLink}>举报</Text>
          </Pressable>
        ) : null}
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}

      {expanded ? (
        <View style={styles.detail}>
          {post.content ? <Text style={styles.contentText}>{post.content}</Text> : null}
          {post.images.length > 0 ? (
            <View style={styles.imageGrid}>
              {post.images.map((url) => (
                <Image
                  key={url}
                  source={{ uri: absoluteUrl(url) }}
                  style={post.images.length === 1 ? styles.singleImage : styles.gridImage}
                />
              ))}
            </View>
          ) : null}
          {post.status === "approved" ? (
            <CommentSection
              post={post}
              onCountChange={(d) => setCommentCount((c) => Math.max(0, c + d))}
              onReportComment={onReportComment}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/* ---------------- 主页面 ---------------- */

export default function MomentsScreen() {
  const { user } = useAuth();
  const [tab, setTab] = useState<"feed" | "mine">("feed");
  const [items, setItems] = useState<MomentPost[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [expandedId, setExpandedId] = useState("");

  const [composeOpen, setComposeOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [images, setImages] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [posting, setPosting] = useState(false);

  const [reportTarget, setReportTarget] = useState<{ kind: "post" | "comment"; id: string } | null>(null);
  const [reportReason, setReportReason] = useState("");
  const [reportBusy, setReportBusy] = useState(false);

  const reqId = useRef(0);

  const loadPage = useCallback(
    async (which: "feed" | "mine", p: number, append = false, pull = false) => {
      const my = ++reqId.current;
      if (!append) {
        if (pull) setRefreshing(true);
        else setLoading(true);
      }
      try {
        const r = which === "feed" ? await momentsApi.feed(p) : await momentsApi.mine(p);
        if (my !== reqId.current) return;
        const list = Array.isArray(r.items) ? r.items : [];
        setItems((prev) => (append ? [...prev, ...list] : list));
        setPage(Number(r.page) || p);
        setHasMore(!!r.hasMore);
        setError("");
      } catch (e) {
        if (my === reqId.current) setError(errMsg(e));
      } finally {
        if (my === reqId.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    void loadPage("feed", 1, false);
  }, [loadPage]);

  const switchTab = (next: "feed" | "mine") => {
    if (next === tab) return;
    setTab(next);
    setExpandedId("");
    setItems([]);
    setPage(1);
    setHasMore(false);
    setNotice("");
    setError("");
    void loadPage(next, 1, false);
  };

  const loadMore = () => {
    if (loading || !hasMore || refreshing) return;
    void loadPage(tab, page + 1, true);
  };

  const pickImages = async () => {
    const remain = MAX_IMAGES - images.length;
    if (remain <= 0) return;
    try {
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: true,
        selectionLimit: remain,
        quality: 0.8,
      });
      if (res.canceled || !res.assets?.length) return;
      const assets = res.assets.slice(0, remain);
      setUploading(true);
      setError("");
      const uploaded: string[] = [];
      try {
        for (const a of assets) {
          if (a.fileSize && a.fileSize > 8 * 1024 * 1024) {
            setError(`${a.fileName ?? "图片"} 超过 8MB，已跳过`);
            continue;
          }
          const type = a.mimeType ?? "image/jpeg";
          const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : type.includes("gif") ? "gif" : "jpg";
          const name = a.fileName ?? `moment-${Date.now()}.${ext}`;
          const r = await momentsApi.uploadImage(a.uri, name, type);
          if (r?.url) uploaded.push(r.url);
        }
      } catch (e) {
        setError(errMsg(e));
      } finally {
        if (uploaded.length > 0) {
          setImages((prev) => [...prev, ...uploaded].slice(0, MAX_IMAGES));
        }
        setUploading(false);
      }
    } catch (e) {
      errorAlert("选择图片失败", e);
    }
  };

  const publish = async () => {
    if (posting) return;
    if (!title.trim()) {
      setError("请填写标题");
      return;
    }
    if (!content.trim() && images.length === 0) {
      setError("写点正文或上传图片再发布吧");
      return;
    }
    setPosting(true);
    setError("");
    setNotice("");
    try {
      await momentsApi.createPost({
        title: title.trim(),
        content: content.trim(),
        images,
      });
      setTitle("");
      setContent("");
      setImages([]);
      setComposeOpen(false);
      setNotice("已提交");
      setTab("mine");
      setExpandedId("");
      setItems([]);
      setPage(1);
      setHasMore(false);
      await loadPage("mine", 1, false);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setPosting(false);
    }
  };

  const submitReport = async () => {
    if (!reportTarget || reportBusy) return;
    const reason = reportReason.trim();
    if (!reason) {
      Alert.alert("提示", "请填写举报原因");
      return;
    }
    setReportBusy(true);
    try {
      if (reportTarget.kind === "post") {
        await momentsApi.reportPost(reportTarget.id, reason);
      } else {
        await momentsApi.reportComment(reportTarget.id, reason);
      }
      setReportTarget(null);
      setReportReason("");
      Alert.alert("已提交举报");
    } catch (e) {
      errorAlert("举报失败", e);
    } finally {
      setReportBusy(false);
    }
  };

  const openReport = (kind: "post" | "comment", id: string) => {
    setReportReason("");
    setReportTarget({ kind, id });
  };

  const tabButton = (which: "feed" | "mine", label: string) => (
    <Pressable
      style={[styles.tabBtn, tab === which && styles.tabBtnActive]}
      onPress={() => switchTab(which)}
    >
      <Text style={[styles.tabBtnText, tab === which && styles.tabBtnTextActive]}>{label}</Text>
    </Pressable>
  );

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.screenTitle}>瓜友圈</Text>
        <View style={styles.headerTabs}>
          {tabButton("feed", "全部")}
          {tabButton("mine", "我的动态")}
          <Pressable
            style={styles.tabBtn}
            onPress={() => void loadPage(tab, 1, false, true)}
            disabled={refreshing}
          >
            <Text style={styles.tabBtnText}>刷新</Text>
          </Pressable>
        </View>
      </View>

      {error ? <Text style={styles.errorBanner}>{error}</Text> : null}
      {notice ? <Text style={styles.noticeBanner}>{notice}</Text> : null}

      {!composeOpen ? (
        <Pressable style={styles.composeBar} onPress={() => setComposeOpen(true)}>
          <Text style={styles.composeBarText}>写动态…</Text>
        </Pressable>
      ) : (
        <View style={styles.composeCard}>
          <View style={styles.composeHead}>
            <Text style={styles.composeTitle}>发布动态</Text>
            <Pressable hitSlop={8} onPress={() => setComposeOpen(false)}>
              <Text style={styles.mutedLink}>收起</Text>
            </Pressable>
          </View>
          <TextInput
            style={styles.input}
            maxLength={MAX_TITLE_LEN}
            placeholder="标题"
            placeholderTextColor="#64748b"
            value={title}
            onChangeText={setTitle}
          />
          <TextInput
            style={[styles.input, styles.textarea]}
            maxLength={MAX_CONTENT_LEN}
            multiline
            textAlignVertical="top"
            placeholder="正文内容…"
            placeholderTextColor="#64748b"
            value={content}
            onChangeText={setContent}
          />
          {images.length > 0 ? (
            <View style={styles.pickedRow}>
              {images.map((url) => (
                <View key={url} style={styles.pickedItem}>
                  <Image source={{ uri: absoluteUrl(url) }} style={styles.pickedImage} />
                  <Pressable
                    style={styles.removeImage}
                    hitSlop={6}
                    onPress={() => setImages((list) => list.filter((x) => x !== url))}
                  >
                    <Text style={styles.removeImageText}>✕</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}
          <View style={styles.composeActions}>
            <Pressable
              style={[styles.imageBtn, (uploading || images.length >= MAX_IMAGES) && styles.btnDisabled]}
              disabled={uploading || images.length >= MAX_IMAGES}
              onPress={() => void pickImages()}
            >
              <Text style={styles.imageBtnText}>
                {uploading
                  ? "上传中…"
                  : images.length > 0
                    ? `添加图片（${images.length}/${MAX_IMAGES}）`
                    : "添加图片"}
              </Text>
            </Pressable>
            <Pressable
              style={[
                styles.publishBtn,
                (posting || uploading || !title.trim() || (!content.trim() && images.length === 0)) &&
                  styles.btnDisabled,
              ]}
              disabled={
                posting || uploading || !title.trim() || (!content.trim() && images.length === 0)
              }
              onPress={() => void publish()}
            >
              <Text style={styles.publishBtnText}>{posting ? "发布中…" : "发布"}</Text>
            </Pressable>
          </View>
        </View>
      )}

      <FlatList
        data={items}
        keyExtractor={(p) => p.id}
        contentContainerStyle={styles.listContent}
        refreshing={refreshing}
        onRefresh={() => void loadPage(tab, 1, false, true)}
        onEndReached={loadMore}
        onEndReachedThreshold={0.4}
        renderItem={({ item }) => (
          <MomentRow
            post={item}
            isMine={item.author.id === user?.id}
            expanded={expandedId === item.id}
            onToggle={() => setExpandedId((cur) => (cur === item.id ? "" : item.id))}
            onChanged={(next) =>
              setItems((list) => list.map((x) => (x.id === next.id ? next : x)))
            }
            onDeleted={(id) => {
              setItems((list) => list.filter((x) => x.id !== id));
              setExpandedId((cur) => (cur === id ? "" : cur));
            }}
            onReportPost={(id) => openReport("post", id)}
            onReportComment={(id) => openReport("comment", id)}
          />
        )}
        ListEmptyComponent={
          loading ? (
            <View style={styles.center}>
              <ActivityIndicator color="#60a5fa" />
            </View>
          ) : (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>
                {tab === "feed" ? "还没有动态，来发第一条吧" : "你还没有发过动态"}
              </Text>
            </View>
          )
        }
        ListFooterComponent={
          hasMore ? (
            <Pressable style={styles.moreBtn} onPress={loadMore} disabled={loading}>
              <Text style={styles.moreBtnText}>{loading ? "加载中…" : "加载更多"}</Text>
            </Pressable>
          ) : undefined
        }
      />

      <Modal
        visible={!!reportTarget}
        transparent
        animationType="fade"
        onRequestClose={() => setReportTarget(null)}
      >
        <Pressable style={styles.modalMask} onPress={() => setReportTarget(null)}>
          <Pressable style={styles.modalCard} onPress={() => undefined}>
            <Text style={styles.modalTitle}>举报</Text>
            <TextInput
              style={[styles.input, styles.textarea]}
              maxLength={300}
              multiline
              textAlignVertical="top"
              placeholder="请填写举报原因"
              placeholderTextColor="#64748b"
              value={reportReason}
              onChangeText={setReportReason}
            />
            <View style={styles.modalActions}>
              <Pressable style={styles.modalCancel} onPress={() => setReportTarget(null)}>
                <Text style={styles.modalCancelText}>取消</Text>
              </Pressable>
              <Pressable
                style={[styles.modalSubmit, (reportBusy || !reportReason.trim()) && styles.btnDisabled]}
                disabled={reportBusy || !reportReason.trim()}
                onPress={() => void submitReport()}
              >
                <Text style={styles.modalSubmitText}>{reportBusy ? "提交中…" : "提交"}</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0b0f17" },
  header: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  screenTitle: { color: "#f1f5f9", fontSize: 20, fontWeight: "700" },
  headerTabs: { flexDirection: "row", gap: 6 },
  tabBtn: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: "#1e293b" },
  tabBtnActive: { backgroundColor: "#2563eb" },
  tabBtnText: { color: "#94a3b8", fontSize: 12 },
  tabBtnTextActive: { color: "#fff", fontWeight: "700" },
  errorBanner: {
    color: "#fca5a5",
    backgroundColor: "rgba(220,38,38,.15)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 13,
  },
  noticeBanner: {
    color: "#86efac",
    backgroundColor: "rgba(22,163,74,.15)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 13,
  },
  composeBar: {
    marginHorizontal: 16,
    marginBottom: 10,
    backgroundColor: "#111827",
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  composeBarText: { color: "#64748b", fontSize: 14 },
  composeCard: {
    marginHorizontal: 16,
    marginBottom: 10,
    backgroundColor: "#111827",
    borderRadius: 10,
    padding: 12,
    gap: 8,
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  composeHead: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  composeTitle: { color: "#e5e7eb", fontSize: 15, fontWeight: "700" },
  input: {
    backgroundColor: "#0f172a",
    borderWidth: 1,
    borderColor: "#1e293b",
    borderRadius: 8,
    color: "#e5e7eb",
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  textarea: { minHeight: 76 },
  pickedRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  pickedItem: { position: "relative" },
  pickedImage: { width: 64, height: 64, borderRadius: 6, backgroundColor: "#1e293b" },
  removeImage: {
    position: "absolute",
    top: 2,
    right: 2,
    backgroundColor: "rgba(0,0,0,.65)",
    borderRadius: 10,
    width: 18,
    height: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  removeImageText: { color: "#fff", fontSize: 10, lineHeight: 13 },
  composeActions: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  imageBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "#1e293b",
  },
  imageBtnText: { color: "#cbd5e1", fontSize: 13 },
  publishBtn: {
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "#2563eb",
  },
  publishBtnText: { color: "#fff", fontSize: 14, fontWeight: "700" },
  btnDisabled: { opacity: 0.45 },
  listContent: { paddingHorizontal: 16, paddingBottom: 28 },
  card: {
    backgroundColor: "#111827",
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  rowTitleLine: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  rowTitle: { color: "#f1f5f9", fontSize: 16, fontWeight: "700", flexShrink: 1 },
  statusBadge: {
    color: "#fbbf24",
    fontSize: 11,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: "rgba(251,191,36,.12)",
    overflow: "hidden",
  },
  statusBad: { color: "#fca5a5", backgroundColor: "rgba(220,38,38,.15)" },
  excerpt: { color: "#94a3b8", fontSize: 13, lineHeight: 19, marginTop: 6 },
  thumbRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 8 },
  thumb: { width: 52, height: 52, borderRadius: 5, backgroundColor: "#1e293b" },
  metaRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10, marginTop: 10 },
  metaText: { color: "#64748b", fontSize: 12, maxWidth: "55%" },
  metaAction: { color: "#94a3b8", fontSize: 12 },
  metaActionActive: { color: "#60a5fa", fontWeight: "700" },
  mutedLink: { color: "#64748b", fontSize: 12 },
  mutedSmall: { color: "#64748b", fontSize: 12 },
  dangerLink: { color: "#f87171", fontSize: 12 },
  error: { color: "#fca5a5", fontSize: 12, marginTop: 6 },
  detail: { marginTop: 10 },
  contentText: { color: "#e5e7eb", fontSize: 14, lineHeight: 21 },
  imageGrid: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 10 },
  singleImage: { width: "100%", aspectRatio: 4 / 3, borderRadius: 6, backgroundColor: "#1e293b" },
  gridImage: { width: "31.5%", aspectRatio: 1, borderRadius: 6, backgroundColor: "#1e293b" },
  commentBox: { borderTopWidth: 1, borderTopColor: "#1e293b", marginTop: 12, paddingTop: 10, gap: 8 },
  commentRow: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  commentAvatar: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: "#1e293b",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  avatarImg: { width: "100%", height: "100%" },
  avatarLetter: { color: "#cbd5e1", fontSize: 12 },
  commentMain: { flex: 1, minWidth: 0 },
  commentMeta: { color: "#64748b", fontSize: 11 },
  commentText: { color: "#e5e7eb", fontSize: 13, marginTop: 2, lineHeight: 18 },
  commentInputRow: { flexDirection: "row", gap: 6, alignItems: "center" },
  commentInput: {
    flex: 1,
    backgroundColor: "#0f172a",
    borderWidth: 1,
    borderColor: "#1e293b",
    borderRadius: 8,
    color: "#e5e7eb",
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  commentSend: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "#2563eb",
  },
  commentSendText: { color: "#fff", fontSize: 12, fontWeight: "700" },
  center: { paddingVertical: 40, alignItems: "center" },
  empty: { paddingVertical: 50, alignItems: "center" },
  emptyText: { color: "#64748b", fontSize: 14 },
  moreBtn: {
    marginTop: 8,
    alignSelf: "center",
    paddingHorizontal: 18,
    paddingVertical: 9,
    borderRadius: 8,
    backgroundColor: "#1e293b",
  },
  moreBtnText: { color: "#cbd5e1", fontSize: 13 },
  modalMask: { flex: 1, backgroundColor: "rgba(0,0,0,.6)", justifyContent: "center", padding: 24 },
  modalCard: { backgroundColor: "#111827", borderRadius: 12, padding: 16, gap: 10 },
  modalTitle: { color: "#f1f5f9", fontSize: 17, fontWeight: "700" },
  modalActions: { flexDirection: "row", justifyContent: "flex-end", gap: 10 },
  modalCancel: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: 8, backgroundColor: "#1e293b" },
  modalCancelText: { color: "#94a3b8", fontSize: 14 },
  modalSubmit: { paddingHorizontal: 18, paddingVertical: 9, borderRadius: 8, backgroundColor: "#2563eb" },
  modalSubmitText: { color: "#fff", fontSize: 14, fontWeight: "700" },
});

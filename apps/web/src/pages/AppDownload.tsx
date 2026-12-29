import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

/** 安装包命名规范：dxg_v{版本号}.apk（发版 = 版本号递增，文件名同步改） */
const APK_NAME_PREFIX = "/downloads/dxg_v";
/**
 * 兜底版本号：只有在 /api/system/app-latest 拿不到数据时才用（比如接口异常、首次部署还没出包）。
 * 页面加载后会向服务端问「当前最新安装包是哪个版本」——以服务器上实际存在的文件为准，
 * 这样构建脚本换了版本号以后，下载页不需要跟着手动改，跳转地址也永远是真实文件。
 */
const FALLBACK_VERSION = "2.0.2";
/** 更新日期（发版时同步修改，仅兜底展示用；优先用接口返回的文件修改时间） */
const UPDATED_AT = "2026-12-29";
/** 源 APK 字节数（构建产物复制，用于展示文件大小；加载时以接口/HEAD 实测值为准） */
const FALLBACK_SIZE = 33595783;

const GRADIENT = "linear-gradient(135deg,#f97316 0%,#e6a23c 45%,#f43f5e 100%)";

/** 字节数 → 人类可读（39211186 → 37.4 MB） */
function fmtSize(bytes: number): string {
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  if (bytes >= 1 << 10) return `${(bytes / (1 << 10)).toFixed(0)} KB`;
  return `${bytes} B`;
}

const FEATURES: Array<{ icon: string; title: string; desc: string; featureKey?: string }> = [
  { icon: "🍉", title: "瓜友圈", desc: "发布标题 + 文字 + 图片动态，支持点赞、评论和举报", featureKey: "moments" },
  { icon: "🛡️", title: "私密通话防录屏", desc: "通话页开启系统级防截屏防录屏；Web 端画面带溯源水印" },
  { icon: "🔁", title: "线路自动切换", desc: "主线路打不开时 App 自动换到备用线路，不用重新安装" },
  { icon: "📞", title: "私密通话", desc: "一对一视频通话，画面只有你们两人可见，可自选是否开麦 / 开摄像头" },
  { icon: "🎙️", title: "付费连麦", desc: "申请即上麦，主播托管收费；VIP 每月还有免费连麦次数" },
  { icon: "👑", title: "充值等级", desc: "VIP1~10 水果勋章按月点亮，福利逐级递增" },
  { icon: "💬", title: "实时弹幕", desc: "弹幕与礼物特效实时同步" },
  { icon: "⚡", title: "低延迟观看", desc: "秒开播放，弱网也能流畅看播" },
];

const STEPS = [
  { icon: "⬇️", title: "下载安装包", desc: "点击上方「下载 Android APK」，通过浏览器完成下载" },
  { icon: "🔓", title: "允许安装未知来源", desc: "安装时系统会提示，选择「允许」或前往设置开启该浏览器的安装权限" },
  { icon: "📲", title: "完成安装", desc: "回到安装界面点击「安装」，完成后打开大西瓜直播 App 登录即玩" },
];

export default function AppDownload() {
  /** 服务端 /api/system/app-latest 返回的当前最新安装包版本（拿不到时用兜底值） */
  const [appVersion, setAppVersion] = useState(FALLBACK_VERSION);
  /** 安装包路径：版本号变化时重新拼（下载按钮 / 二维码 / 安全提示都用它） */
  const apkPath = `${APK_NAME_PREFIX}${appVersion}.apk`;
  /** 服务器上还没有这个版本的安装包（部署时跳过了编安装包，或者还在编）：不能拿旧包的大小冒充 */
  const [apkMissing, setApkMissing] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [apkSize, setApkSize] = useState<number | null>(null);
  /** 服务端给的更新时间（毫秒），格式化成 YYYY-MM-DD 展示；拿不到用兜底日期 */
  const [updatedAt, setUpdatedAt] = useState(UPDATED_AT);
  const [momentsEnabled, setMomentsEnabled] = useState(false);

  // 问服务端当前最新安装包是哪一个版本（不写死版本号：发版只改构建脚本，页面自动跟上）
  useEffect(() => {
    fetch("/api/system/app-latest")
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        const info = body?.data;
        if (!info || typeof info.version !== "string" || !/^\d+(\.\d+)*$/.test(info.version)) return;
        setAppVersion(info.version);
        if (typeof info.sizeBytes === "number" && info.sizeBytes > 0) setApkSize(info.sizeBytes);
        if (typeof info.updatedAt === "number" && info.updatedAt > 0) {
          setUpdatedAt(new Date(info.updatedAt).toISOString().slice(0, 10));
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    fetch("/api/system/features")
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (body?.data?.momentsEnabled === true) setMomentsEnabled(true);
      })
      .catch(() => undefined);
  }, []);

  // 二维码 / 实测大小：版本号确定后按真实路径重新生成（拿不到接口时退化为兜底版本）
  useEffect(() => {
    const url = `${window.location.origin}${apkPath}`;
    import("qrcode")
      .then((QR) => QR.toDataURL(url, { width: 220, margin: 1 }))
      .then((dataUrl) => setQrDataUrl(dataUrl))
      .catch(() => setQrDataUrl(""));
    // 实测 APK 大小（失败回落兜底值）
    fetch(apkPath, { method: "HEAD" })
      .then((r) => {
        const len = Number(r.headers.get("content-length"));
        if (r.ok && Number.isFinite(len) && len > 0) {
          setApkSize(len);
          setApkMissing(false);
        } else if (r.status === 404) setApkMissing(true);
      })
      .catch(() => undefined);
  }, [apkPath]);

  const size = apkSize ?? FALLBACK_SIZE;

  return (
    <div className="container" style={{ maxWidth: 1080, margin: "0 auto", padding: "24px 16px 48px" }}>
      {/* Hero */}
      <div
        className="card"
        style={{
          textAlign: "center",
          padding: "36px 24px 28px",
          background: "linear-gradient(135deg,rgba(230,162,60,.18),rgba(244,63,94,.12))",
          border: "1px solid rgba(230,162,60,.35)",
        }}
      >
        <div style={{ fontSize: 44 }}>🍉</div>
        <h1 style={{ margin: "8px 0 4px", fontSize: 28 }}>大西瓜直播 App</h1>
        <p className="muted" style={{ margin: "0 0 16px" }}>
          随时随地开播、看播、打赏、连麦，一个 App 全搞定
        </p>

        {/* 下载大按钮 + 版本信息 */}
        <a className="btn btn-primary btn-lg" href={apkPath} style={{ marginBottom: 12 }}>
          ⬇️ 下载 Android APK
        </a>
        <div className="small muted" style={{ display: "flex", justifyContent: "center", gap: 14, flexWrap: "wrap" }}>
          <span>版本 v{appVersion}</span>
          {apkMissing ? <span>安装包正在生成，稍后再来下载</span> : <span>{fmtSize(size)}</span>}
          <span>更新于 {updatedAt}</span>
          <span>Android 7.0+（arm64 真机）</span>
        </div>
      </div>

      {/* Feature 卡 */}
      <div className="grid grid-3" style={{ marginTop: 20, gap: 14 }}>
        {FEATURES.filter((f) => f.featureKey !== "moments" || momentsEnabled).map((f) => (
          <div className="card card-hover" key={f.title}>
            <div className="feature-icon">{f.icon}</div>
            <h3 style={{ fontSize: 16 }}>{f.title}</h3>
            <p className="muted small" style={{ margin: 0 }}>{f.desc}</p>
          </div>
        ))}
      </div>

      {/* 扫码下载 + 安装引导 */}
      <div className="grid grid-2" style={{ marginTop: 20, gap: 14 }}>
        <div className="card" style={{ textAlign: "center" }}>
          <h3 style={{ margin: "0 0 12px", fontSize: 16 }}>📱 扫码直接下载</h3>
          {qrDataUrl ? (
            <img
              src={qrDataUrl}
              alt="APK 下载二维码"
              width={220}
              height={220}
              style={{ borderRadius: 12, background: "#fff", padding: 8 }}
            />
          ) : (
            <div style={{ width: 220, height: 220, margin: "0 auto", borderRadius: 12, background: "rgba(148,163,184,.15)" }} />
          )}
          <p className="muted small" style={{ margin: "12px 0 0" }}>
            用手机浏览器 / 相机扫码，直达 APK 下载链接
          </p>
        </div>

        <div className="card">
          <h3 style={{ margin: "0 0 12px", fontSize: 16 }}>🛠️ 安装引导（安卓三步）</h3>
          <ol style={{ margin: 0, paddingLeft: 4, listStyle: "none" }}>
            {STEPS.map((s, i) => (
              <li key={s.title} className="flex" style={{ gap: 12, padding: "10px 0", alignItems: "flex-start" }}>
                <span
                  style={{
                    flexShrink: 0,
                    width: 30,
                    height: 30,
                    borderRadius: 999,
                    background: GRADIENT,
                    color: "#fff",
                    fontWeight: 700,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 14,
                  }}
                >
                  {i + 1}
                </span>
                <span>
                  <b style={{ fontSize: 14 }}>{s.icon} {s.title}</b>
                  <br />
                  <span className="muted small">{s.desc}</span>
                </span>
              </li>
            ))}
          </ol>
          <div
            className="small"
            style={{
              marginTop: 8,
              padding: "10px 12px",
              borderRadius: 10,
              background: "rgba(34,197,94,.1)",
              border: "1px solid rgba(34,197,94,.3)",
              color: "#22c55e",
            }}
          >
            🍏 iOS 版本暂未上线，可先用网页版观看和开播。
          </div>
        </div>
      </div>

      {/* 安全提示 */}
      <div className="card" style={{ marginTop: 20, padding: "18px 20px" }}>
        <h3 style={{ margin: "0 0 10px", fontSize: 16 }}>🛡️ 安全提示</h3>
        <ul className="muted small" style={{ margin: 0, paddingLeft: 18, lineHeight: 2 }}>
          <li>请<b>只从本官方页面</b>下载大西瓜直播 App，勿通过第三方网站或聊天群里的链接下载安装包。</li>
          <li>请核对安装包名称、版本号与本页标注一致（如 <code>dxg_v{appVersion}.apk</code>）后再安装。</li>
          <li>安装时如被手机管家/杀毒软件拦截，属未知来源应用的常规提醒，核对来源后选择允许即可。</li>
          <li>App 只在本官网分发，<b>不会上架任何应用商店</b>；遇到「大西瓜直播」冒充应用请勿下载并向管理员举报。</li>
        </ul>
        <p className="small" style={{ margin: "12px 0 0" }}>
          已在电脑上？<Link to="/">回到大西瓜直播网页版 →</Link>
        </p>
      </div>
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import LiveThumb from "../components/LiveThumb";
import VipDialog from "../components/VipDialog";
import { useAuth } from "../context/AuthContext";
import { get } from "../lib/api";

interface RoomItem {
  id: string;
  title: string;
  ownerId: string;
  category: string;
  status: string;
  playbackUrl?: string;
  viewerCount: number;
}

interface TvboxMyUrl {
  token: string;
  expiresAt: number;
  txtUrl: string;
  m3uUrl: string;
  configUrl: string;
  member: boolean;
}

interface ConfigEntry {
  key: string;
  url: string;
  desc: string;
}

/** 人数缩写：1000 → 1k，10000 → 1万 */
function fmtViewers(n: number): string {
  if (n >= 1e8) return `${Math.round(n / 1e8)}亿`;
  if (n >= 1e4) return `${Math.round(n / 1e4)}万`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

const ORIGIN = window.location.origin;
void ORIGIN; // 保留：本地调试直连时可用 `${ORIGIN}/api/...` 替换相对地址

/** 复制到剪贴板；clipboard API 不可用时回落 execCommand */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

export default function TvChannels() {
  const { user, loading: authLoading } = useAuth();
  const [rooms, setRooms] = useState<RoomItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [qrs, setQrs] = useState<string[]>(["", "", ""]);
  const [copied, setCopied] = useState<string>("");
  const [myUrl, setMyUrl] = useState<TvboxMyUrl | null>(null);
  const [myUrlErr, setMyUrlErr] = useState("");
  const [vipOpen, setVipOpen] = useState(false);

  const loadMyUrl = useCallback(() => {
    setMyUrlErr("");
    get<TvboxMyUrl>("/tvbox/my-url")
      .then(setMyUrl)
      .catch((e: unknown) =>
        setMyUrlErr(e instanceof Error ? e.message : "获取订阅地址失败"),
      );
  }, []);

  useEffect(() => {
    let alive = true;
    const load = () => {
      get<RoomItem[]>("/room/list")
        .then((r) => {
          if (!alive) return;
          setRooms(r.filter((x) => x.status === "active"));
          setLoading(false);
        })
        .catch(() => alive && setLoading(false));
    };
    load();
    // 20s 轮询在线人数；后台标签页跳过
    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, 20000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  // 登录用户拉取个人专属订阅地址（后端会带 member 标记，非会员仅展示开通引导）
  useEffect(() => {
    if (user) loadMyUrl();
    else setMyUrl(null);
  }, [user, loadMyUrl]);

  // 三个配置地址各生成一枚二维码（白底 220px，手机/电视扫码直接填源）
  useEffect(() => {
    if (!myUrl?.member) return;
    let alive = true;
    const entries: ConfigEntry[] = [
      { key: "live.txt", url: myUrl.txtUrl, desc: "" },
      { key: "live.m3u", url: myUrl.m3uUrl, desc: "" },
      { key: "config.json", url: myUrl.configUrl, desc: "" },
    ];
    Promise.all(
      entries.map((u) =>
        import("qrcode")
          .then((QR) => QR.toDataURL(u.url, { width: 220, margin: 1 }))
          .catch(() => ""),
      ),
    ).then((urls) => {
      if (alive) setQrs(urls);
    });
    return () => {
      alive = false;
    };
  }, [myUrl]);

  const onCopy = async (key: string, url: string) => {
    const ok = await copyText(url);
    if (ok) {
      setCopied(key);
      setTimeout(() => setCopied(""), 1500);
    }
  };

  const isMember = myUrl?.member === true;
  const entries: ConfigEntry[] = myUrl
    ? [
        {
          key: "live.txt",
          url: myUrl.txtUrl,
          desc: "TVBox 直播源 txt 格式，兼容大多数壳",
        },
        {
          key: "live.m3u",
          url: myUrl.m3uUrl,
          desc: "M3U 格式，OK影视 / 影视仓通用",
        },
        {
          key: "config.json",
          url: myUrl.configUrl,
          desc: "TVBox 完整配置（含直播源地址）",
        },
      ]
    : [];

  return (
    <div className="container">
      <div className="page-head">
        <div>
          <h2 className="page-title">📺 电视频道模式</h2>
          <p className="page-sub">在电视大屏上像看电视一样观看大西瓜直播</p>
        </div>
      </div>

      {/* 说明条 */}
      <div
        className="card"
        style={{
          padding: "12px 18px",
          marginBottom: 22,
          display: "flex",
          alignItems: "center",
          gap: 10,
          borderLeft: "3px solid var(--accent, #f97316)",
        }}
      >
        <span style={{ fontSize: 20 }}>📡</span>
        <span>
          电视频道模式为会员专享 · 个人专属配置地址见下方（token 30 天有效）
        </span>
      </div>

      {/* 未登录：引导登录 */}
      {!authLoading && !user ? (
        <div
          className="card"
          style={{ padding: "48px 24px", textAlign: "center", marginBottom: 24 }}
        >
          <div style={{ fontSize: 44, marginBottom: 12 }}>📺</div>
          <h3 style={{ margin: "0 0 8px" }}>电视频道模式需会员</h3>
          <p className="muted" style={{ margin: "0 0 18px" }}>
            登录并开通会员后，可获得个人专属 TVBox
            订阅地址，在电视/手机壳上观看全部在播频道
          </p>
          <Link to="/login" className="btn" style={{ textDecoration: "none" }}>
            登录后获取订阅地址
          </Link>
        </div>
      ) : null}

      {/* 已登录非会员：开通引导 */}
      {!authLoading && user && myUrl && !isMember ? (
        <div
          className="card"
          style={{ padding: "48px 24px", textAlign: "center", marginBottom: 24 }}
        >
          <div style={{ fontSize: 44, marginBottom: 12 }}>👑</div>
          <h3 style={{ margin: "0 0 8px" }}>电视频道模式需会员</h3>
          <p className="muted" style={{ margin: "0 0 18px" }}>
            你的订阅地址已生成，但会员未生效，TVBox
            填入会提示「订阅失败」。开通会员后地址立即可用。
          </p>
          <button className="btn" onClick={() => setVipOpen(true)}>
            开通会员查看频道
          </button>
        </div>
      ) : null}

      {/* 频道墙 */}
      <h3 style={{ margin: "0 0 14px", fontSize: 18 }}>
        频道墙
        <span className="badge" style={{ marginLeft: 10 }}>
          {loading ? "加载中…" : `${rooms.length} 个在播频道`}
        </span>
      </h3>
      {loading && rooms.length === 0 ? (
        <div className="grid grid-3" aria-hidden>
          {[0, 1, 2].map((i) => (
            <div className="card" key={i}>
              <span className="skeleton skeleton-card" style={{ height: 140 }} />
              <span
                className="skeleton skeleton-line"
                style={{ width: "60%", marginTop: 14 }}
              />
            </div>
          ))}
        </div>
      ) : rooms.length === 0 ? (
        <div className="empty" style={{ padding: "60px 0" }}>
          <div style={{ fontSize: 44, marginBottom: 12 }}>📺</div>
          <p style={{ margin: 0 }}>暂无在播频道，开播后自动出现在这里</p>
        </div>
      ) : (
        <div className="grid grid-3">
          {rooms.map((r) => (
            <Link
              to={`/room/${r.id}`}
              key={r.id}
              className="card card-hover"
              style={{ color: "inherit" }}
            >
              <LiveThumb roomId={r.id} playbackUrl={r.playbackUrl} />
              <div className="flex between" style={{ marginTop: 14 }}>
                <span className="flex" style={{ gap: 6 }}>
                  <span className="badge badge-live">LIVE</span>
                  <span className="badge">📺 {r.category || "未分类"}</span>
                </span>
                <span className="badge">👀 {fmtViewers(r.viewerCount)}</span>
              </div>
              <h3 style={{ margin: "10px 0 0", fontSize: 16 }}>{r.title}</h3>
            </Link>
          ))}
        </div>
      )}

      {/* TVBox 配置区（会员可见） */}
      <h3 style={{ margin: "36px 0 6px", fontSize: 18 }}>TVBox 配置地址</h3>
      {myUrlErr && (
        <p className="muted small" style={{ margin: "0 0 12px", color: "var(--red)" }}>
          {myUrlErr}
        </p>
      )}
      {!user ? (
        <p className="muted small" style={{ margin: "0 0 16px" }}>
          登录并开通会员后，这里会显示你的个人专属订阅地址（含 token，请勿外传）
        </p>
      ) : isMember && myUrl ? (
        <>
          <p className="muted small" style={{ margin: "0 0 16px" }}>
            手机 / 电视端播放器填入以下任一地址即可观看全部频道，扫码免手输 ·
            地址含个人 token（30 天有效），请勿分享给他人
          </p>
          <div className="grid grid-3">
            {entries.map((entry, i) => (
              <div className="card" key={entry.key} style={{ padding: 18 }}>
                <div className="flex between" style={{ alignItems: "center" }}>
                  <span className="badge badge-live">{entry.key}</span>
                  <button
                    className="btn btn-sm"
                    onClick={() => onCopy(entry.key, entry.url)}
                  >
                    {copied === entry.key ? "✅ 已复制" : "复制"}
                  </button>
                </div>
                <p
                  className="small"
                  style={{
                    margin: "12px 0",
                    wordBreak: "break-all",
                    userSelect: "all",
                  }}
                >
                  {entry.url}
                </p>
                <p className="muted small" style={{ margin: "0 0 14px" }}>
                  {entry.desc}
                </p>
                <div
                  style={{
                    background: "#fff",
                    borderRadius: 10,
                    padding: 10,
                    width: 220,
                    height: 220,
                    margin: "0 auto",
                  }}
                >
                  {qrs[i] ? (
                    <img
                      src={qrs[i]}
                      alt={`${entry.key} 二维码`}
                      width={200}
                      height={200}
                      style={{ display: "block" }}
                    />
                  ) : (
                    <div
                      style={{
                        width: 200,
                        height: 200,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "#999",
                        fontSize: 13,
                      }}
                    >
                      生成中…
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
          <p className="muted small" style={{ margin: "12px 0 0" }}>
            token 到期时间：
            {myUrl.expiresAt
              ? new Date(myUrl.expiresAt).toLocaleString("zh-CN", { hour12: false })
              : "—"}
            ，过期后回到本页重新复制即可（地址会自动续期）。
          </p>
        </>
      ) : user && myUrl ? null : (
        <p className="muted small" style={{ margin: "0 0 16px" }}>
          正在获取你的订阅地址…
        </p>
      )}

      {/* 接入指南折叠区 */}
      <details className="card" style={{ marginTop: 24, padding: "14px 18px" }}>
        <summary style={{ cursor: "pointer", fontWeight: 600 }}>
          📖 接入指南（TVBox / OK影视 · 手机版 & 电视版）
        </summary>
        <div
          className="small"
          style={{ marginTop: 12, lineHeight: 1.9 }}
          >
          <p style={{ margin: "0 0 8px" }}>
            <strong>手机端：</strong>
            安装 TVBox 或 OK影视 → 进入「设置/配置地址」→ 扫码或粘贴上方
            config.json 地址 → 确定返回首页即可观看。
          </p>
          <p style={{ margin: 0 }}>
            <strong>电视端：</strong>
            打开 TV 版 → 遥控器进「设置」→ 选「配置地址」→ 输入上方
            config.json 地址（可用手机扫码截图传屏）→ 保存返回，频道自动加载。
          </p>
        </div>
      </details>

      {vipOpen && (
        <VipDialog
          onClose={() => setVipOpen(false)}
          onPurchased={() => loadMyUrl()}
        />
      )}
    </div>
  );
}

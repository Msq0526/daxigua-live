import { useEffect, useRef, useState } from "react";
import { API_BASE, del, get, post } from "../../lib/api";
import Player from "../../components/Player";

interface Features {
  maintenanceEnabled: boolean;
  maintenanceMessage?: string;
  registrationEnabled: boolean;
  /** 注册界面出不出「邀请码（选填）」一栏 */
  inviteCodeEnabled: boolean;
  /** 密码强度策略：注册/改密需 ≥10 位且含大小写字母、数字、特殊符号；旧账号下次密码登录时核验 */
  passwordPolicyEnabled: boolean;
  recordingEnabled: boolean;
  transcodingEnabled: boolean;
  lotteryEnabled: boolean;
  publicListEnabled: boolean;
  vodEnabled?: boolean;
  userSocialEnabled?: boolean;
  momentsEnabled?: boolean;
  webrtcPlaybackEnabled?: boolean;
}

const PAY_PROVIDERS = [
  { value: "manual", label: "收款码（人工核账）" },
  { value: "epay", label: "易支付" },
  { value: "localpay", label: "易支付（本地接口）" },
  { value: "alipay", label: "支付宝" },
  { value: "wechat", label: "微信支付" },
  { value: "stripe", label: "Stripe" },
] as const;

const PAY_FIELD_LABELS: Record<string, Record<string, string>> = {
  // 收款码没有网关凭据：图片在「收款与货币」卡片里上传，这里只管启停
  manual: {},
  epay: { pid: "商户 PID", key: "商户密钥", gateway: "网关地址（https://…）" },
  // 本地支付接口的凭据在 .env（LOCALPAY_*），服务端与 pay-local-api 共用；这里只提供启停
  localpay: {},
  alipay: {
    appId: "AppID",
    privateKey: "应用私钥（RSA2，可粘贴无头尾 base64）",
    alipayPublicKey: "支付宝公钥",
    gateway: "网关（默认 openapi.alipay.com）",
  },
  wechat: {
    appId: "AppID（公众号/服务号）",
    mchId: "商户号 MchID",
    apiV3Key: "APIv3 密钥（32 字符）",
    serialNo: "商户证书序列号",
    privateKey: "商户 API 私钥（可粘贴无头尾 base64）",
  },
  stripe: { secretKey: "Secret Key", webhookSecret: "Webhook Secret", currency: "计费货币（默认 usd）" },
};

/** 输入时也不回显的密钥字段 */
const PAY_SECRET_FIELDS = new Set(["key", "privateKey", "apiV3Key", "secretKey", "webhookSecret"]);

/** 站点与 OAuth 登录：保存于 system:config，优先于环境变量，即时生效 */
const SITE_FIELDS: { key: string; label: string; placeholder?: string }[] = [
  { key: "app_base_url", label: "站点对外地址", placeholder: "https://live.example.com（支付回调 / 播放地址基于此生成）" },
  {
    key: "backup_domains",
    label: "App 备用域名",
    placeholder: "https://backup1.example.com, https://backup2.example.com（主域名打不开时 App 自动依次切换）",
  },
];

/** 域名导航页：备用域名沿用上面的「App 备用域名」，这里只放导航页专用的两项；导航域名本身在部署时用 --nav-domain 指定 */
const NAV_FIELDS: { key: string; label: string; placeholder?: string }[] = [
  {
    key: "favorite_domains",
    label: "收藏域名",
    placeholder: "https://fav1.example.com, https://fav2.example.com（只显示在域名导航页，不推给 App）",
  },
  { key: "nav_redirect_seconds", label: "自动跳转秒数", placeholder: "60（导航页无操作多少秒后自动进首用域名；0 = 不自动跳转）" },
];

const OAUTH_FIELDS: { key: string; label: string; placeholder?: string }[] = [
  { key: "oauth_provider_name", label: "提供方名称", placeholder: "如 LinuxDO（登录按钮展示名）" },
  { key: "oauth_client_id", label: "Client ID" },
  { key: "oauth_client_secret", label: "Client Secret" },
  { key: "oauth_auth_url", label: "授权地址 Auth URL", placeholder: "https://…/oauth2/authorize" },
  { key: "oauth_token_url", label: "令牌地址 Token URL", placeholder: "https://…/oauth2/token" },
  { key: "oauth_userinfo_url", label: "用户信息地址 UserInfo URL", placeholder: "https://…/api/user" },
  { key: "oauth_redirect_uri", label: "回调地址（留空自动推导）", placeholder: "{站点地址}/api/auth/oauth-callback" },
];

interface PublicPayConfig {
  currencyName: string;
  currencySymbol: string;
  currencyIcon: string;
  currencyAppVisible: boolean;
  coinRatio: number;
  minWithdrawal: number;
  withdrawalFee: number;
  manualQrAlipay: string;
  manualQrWechat: string;
  manualPayTip: string;
}

/** 收款码 / 货币：与后端 system:config 的 snake_case key 一一对应，值统一按字符串提交 */
const PAY_KEYS = [
  "manual_pay_tip",
  "gift_coin_ratio",
  "currency_name",
  "currency_symbol",
  "currency_icon",
  "currency_app_visible",
] as const;

/** 付费连麦配置：与后端 system:config 的 snake_case key 一一对应，值统一按字符串提交 */
const MIC_KEYS = ["mic_enabled", "mic_price_coins", "mic_max_seats"] as const;

/** 1v1 私密通话配置：开关 + 时长档位（JSON 数组 [{minutes,coins}]，后台可改） */
const PV_KEYS = ["pv_enabled", "pv_packages"] as const;

/** 会员（VIP）配置：与后端 system:config 的 snake_case key 一一对应，值统一按字符串提交 */
const VIP_KEYS = [
  "vip_enabled",
  "vip_price_coins",
  "vip_duration_hours",
  "vip_packages",
  "free_trial_seconds",
  "trial_scope",
] as const;

/** VIP 档位编辑行（days=0 表示永久会员） */
interface VipPkgRow {
  days: string;
  coins: string;
  label: string;
}

/** PV 时长档位编辑行（分钟 + 整档价格） */
interface PvPkgRowMinutes {
  minutes: string;
  coins: string;
}

/** 付费直播全局开关：关闭后所有房间的 paid-toggle 接口返回 403 */
const PAID_ROOM_KEYS = ["paid_room_enabled"] as const;

/** 客服设置：QQ 号 + 工作时间（悬浮窗同款展示） */
const CS_KEYS = ["customer_service_qq", "customer_service_hours"] as const;

function publicToForm(r: PublicPayConfig): Record<string, string> {
  return {
    manual_pay_tip: r.manualPayTip ?? "",
    gift_coin_ratio: Number.isFinite(r.coinRatio) ? String(r.coinRatio) : "100",
    currency_name: r.currencyName ?? "",
    currency_symbol: r.currencySymbol ?? "",
    currency_icon: r.currencyIcon ?? "",
    currency_app_visible: r.currencyAppVisible ? "true" : "false",
  };
}

/** 图片预览：空地址提示未配置，加载失败提示具体地址（图标与收款码共用） */
function ImagePreview({ src, alt, width = 140 }: { src: string; alt: string; width?: number }) {
  const url = src.trim();
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [url]);

  if (!url) return <p className="muted small" style={{ margin: "6px 0 0" }}>未配置</p>;

  return (
    <div style={{ marginTop: 8 }}>
      {broken ? (
        <p className="muted small" style={{ margin: 0 }}>图片无法加载：{url}</p>
      ) : (
        <img
          src={url}
          alt={alt}
          width={width}
          onError={() => setBroken(true)}
          style={{
            display: "block",
            width,
            borderRadius: width > 40 ? 8 : 0,
            border: width > 40 ? "1px solid var(--border)" : "none",
            objectFit: "contain",
          }}
        />
      )}
      <p className="muted small" style={{ margin: "6px 0 0", wordBreak: "break-all" }}>{url}</p>
    </div>
  );
}

/** 收款码历史图（后台上传的每一张，active=当前使用） */
interface QrImage {
  id: string;
  channel: "alipay" | "wechat";
  file_path: string;
  active: number;
  url: string;
  created_at: string | number;
}

/** multipart 上传：api() 默认 JSON 头，这里单独走 fetch（cookie 同源带上） */
async function uploadQr(channel: "alipay" | "wechat", file: File): Promise<QrImage> {
  const fd = new FormData();
  fd.append("channel", channel);
  fd.append("file", file);
  const res = await fetch(`${API_BASE}/api/admin/qr/upload`, {
    method: "POST",
    credentials: "include",
    body: fd,
  });
  const body = (await res.json()) as { code: number; message: string; data?: QrImage };
  if (body.code !== 0) throw new Error(body.message || "上传失败");
  return body.data!;
}

/** 单个频道收款码卡片：当前图预览 + 上传替换 + 历史记录切换 + 健康检测 */
function QrCard({
  channel,
  title,
  onChanged,
}: {
  channel: "alipay" | "wechat";
  title: string;
  onChanged?: (msg: { text: string; ok: boolean }) => void;
}) {
  const [current, setCurrent] = useState<string>("");
  const [history, setHistory] = useState<QrImage[]>([]);
  const [busy, setBusy] = useState(false);
  const [localMsg, setLocalMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const show = (m: { text: string; ok: boolean }) => {
    setLocalMsg(m);
    onChanged?.(m);
  };

  const loadList = () => {
    get<QrImage[]>(`/admin/qr/list?channel=${channel}`)
      .then((rows) => {
        setHistory(rows);
        setCurrent(rows.find((r) => r.active === 1)?.url ?? "");
      })
      .catch(() => undefined);
  };

  useEffect(() => {
    loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel]);

  const onPick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setLocalMsg(null);
    try {
      await uploadQr(channel, file);
      loadList();
      show({ text: `${title}已上传并启用`, ok: true });
    } catch (e) {
      show({ text: `${title}上传失败：${(e as Error).message}`, ok: false });
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const activate = async (id: string) => {
    setBusy(true);
    try {
      await post("/admin/qr/activate", { id });
      loadList();
      show({ text: `${title}已切换，充值页立即生效`, ok: true });
    } catch (e) {
      show({ text: (e as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    try {
      await del(`/admin/qr/${id}`);
      loadList();
    } catch (e) {
      show({ text: (e as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  };

  const healthCheck = async () => {
    setBusy(true);
    try {
      const r = await post<{ channel: string; healthy: boolean; action: string; detail?: string }>(
        "/admin/qr/health-check",
        { channel },
      );
      show(
        r.healthy
          ? { text: `${title}检测通过：文件、地址、配置均正常`, ok: true }
          : { text: `${title}异常（${r.action}）：${r.detail ?? "已自动切换到最近健康图"}`, ok: false },
      );
      loadList();
    } catch (e) {
      show({ text: (e as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="field">
      <label>{title}</label>
      <div style={{ display: "flex", gap: 12, alignItems: "flex-start", marginTop: 4 }}>
        <div
          style={{
            width: 140,
            height: 140,
            border: "1px solid var(--border)",
            borderRadius: 8,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
            background: "var(--bg, transparent)",
          }}
        >
          {current ? (
            <img
              key={current}
              src={current}
              alt={`${title}当前图片`}
              width={138}
              style={{ objectFit: "contain" }}
              onError={(e) => {
                (e.target as HTMLImageElement).style.display = "none";
              }}
            />
          ) : (
            <span className="muted small">未上传</span>
          )}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            style={{ display: "none" }}
            onChange={(e) => void onPick(e.target.files?.[0])}
          />
          <button className="btn btn-primary" disabled={busy} onClick={() => fileRef.current?.click()}>
            {busy ? "处理中…" : "上传新图（自动启用）"}
          </button>
          <button className="btn" disabled={busy} onClick={() => void healthCheck()}>
            检测当前收款码
          </button>
          <span className="muted small">支持 png / jpeg / webp，≤ 2MB</span>
        </div>
      </div>
      {history.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <p className="muted small" style={{ margin: "0 0 6px" }}>
            历史记录（点图切换使用；每分钟自动健康巡检，异常时自动切到最近健康图）
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {history.slice(0, 5).map((img) => (
              <div
                key={img.id}
                style={{
                  position: "relative",
                  border: img.active === 1 ? "2px solid var(--primary, #4f7cff)" : "1px solid var(--border)",
                  borderRadius: 6,
                  padding: 2,
                  cursor: busy ? "wait" : "pointer",
                }}
                title={img.active === 1 ? "当前使用中" : "点击切换为使用这张"}
                onClick={() => img.active !== 1 && void activate(img.id)}
              >
                <img src={img.url} alt={`${title}历史图`} width={56} height={56} style={{ objectFit: "contain" }} />
                {img.active === 1 && (
                  <span
                    className="muted"
                    style={{ position: "absolute", top: -10, right: -4, fontSize: 12 }}
                    title="当前使用中"
                  >
                    ✅
                  </span>
                )}
                {img.active !== 1 && (
                  <span
                    style={{ position: "absolute", top: -10, right: -4, fontSize: 12, cursor: "pointer" }}
                    title="删除这张历史图"
                    onClick={(e) => {
                      e.stopPropagation();
                      void remove(img.id);
                    }}
                  >
                    🗑️
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      {localMsg && (
        <p className="muted small" style={{ margin: "8px 0 0", color: localMsg.ok ? "inherit" : "var(--danger, #d33)" }}>
          {localMsg.text}
        </p>
      )}
    </div>
  );
}

/** 客服二维码上传（独立于收款码：存 uploads/qr/cs_*.png，公开 GET /api/cs/qr 取图） */
async function uploadCsQr(file: File): Promise<{ url: string }> {
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch(`${API_BASE}/api/admin/cs-qr/upload`, {
    method: "POST",
    credentials: "include",
    body: fd,
  });
  const body = (await res.json()) as { code: number; message: string; data?: { url: string } };
  if (body.code !== 0) throw new Error(body.message || "上传失败");
  return body.data!;
}

export default function AdminSettings() {
  const [features, setFeatures] = useState<Features | null>(null);
  const [config, setConfig] = useState<Record<string, string>>({});
  const [annTitle, setAnnTitle] = useState("");
  const [annContent, setAnnContent] = useState("");
  const [msg, setMsg] = useState("");
  /** 顶部提示是否为错误（失败时不能显示成绿色的成功提示） */
  const [msgErr, setMsgErr] = useState(false);
  const flash = (text: string, ok = true) => {
    setMsg(text);
    setMsgErr(!ok);
  };
  const [payProvider, setPayProvider] = useState<string>("epay");
  const [payConfig, setPayConfig] = useState<Record<string, string>>({});
  const [gateways, setGateways] = useState<
    { provider: string; configured: boolean; enabled: boolean }[]
  >([]);
  const [payForm, setPayForm] = useState<Record<string, string>>({});
  const [payMsg, setPayMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [paySaving, setPaySaving] = useState(false);
  const [micForm, setMicForm] = useState<Record<string, string>>({});
  const [pvForm, setPvForm] = useState<Record<string, string>>({});
  const [pvMsg, setPvMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [pvSaving, setPvSaving] = useState(false);
  // 进行中的私密通话（监看）。地址由服务端带 60 秒有效的监看凭据；过期后点「刷新」重新获取
  const [pvActive, setPvActive] = useState<{
    callId: string;
    roomId: string;
    userName: string;
    status: string;
    minutes: number;
    callerPlaybackUrl?: string;
    ownerPlaybackUrl?: string;
  }[]>([]);
  // PV 时长档位编辑行（从 pvForm.pv_packages JSON 解析同步）
  const [pvPkgRows, setPvPkgRows] = useState<PvPkgRowMinutes[]>([]);
  const [micMsg, setMicMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [micSaving, setMicSaving] = useState(false);
  const [vipForm, setVipForm] = useState<Record<string, string>>({});
  const [vipMsg, setVipMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [vipSaving, setVipSaving] = useState(false);
  // VIP 档位编辑行（从 vipForm.vip_packages JSON 解析；days=0 表示永久会员）
  const [vipPkgRows, setVipPkgRows] = useState<VipPkgRow[]>([]);
  const [paidRoomForm, setPaidRoomForm] = useState<Record<string, string>>({});
  const [paidRoomMsg, setPaidRoomMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [paidRoomSaving, setPaidRoomSaving] = useState(false);
  const [csForm, setCsForm] = useState<Record<string, string>>({});
  const [csMsg, setCsMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [csSaving, setCsSaving] = useState(false);
  const [csQrUrl, setCsQrUrl] = useState("");
  const [csQrBusy, setCsQrBusy] = useState(false);
  const csQrFileRef = useRef<HTMLInputElement>(null);

  /** 统一从公开配置接口取值，保证表单与实际生效值一致 */
  const fetchPayConfig = async () => publicToForm(await get<PublicPayConfig>("/system/config"));

  const applyPayConfig = (next: Record<string, string>) => {
    setPayForm(next);
    // 与经济配置卡片里的充值比例保持同步
    setConfig((prev) => ({ ...prev, gift_coin_ratio: next.gift_coin_ratio ?? prev.gift_coin_ratio }));
  };

  const loadPayConfig = () => {
    fetchPayConfig()
      .then(applyPayConfig)
      .catch(() => undefined);
  };

  const loadGateways = () => {
    get<{ provider: string; configured: boolean; enabled: boolean }[]>("/admin/payment-gateways")
      .then(setGateways)
      .catch(() => undefined);
  };

  const load = () => {
    get<Features>("/admin/features").then(setFeatures).catch(() => undefined);
    get<Record<string, string>>("/admin/config")
      .then((r) => {
        setConfig(r);
        // 公告输入框回填当前公告：不回填的话，打开设置页直接点「发布公告」会把线上公告清空
        setAnnTitle(r.announcement_title ?? "");
        setAnnContent(r.announcement ?? "");
      })
      .catch(() => undefined);
    loadGateways();
    loadPayConfig();
    loadMicConfig();
    loadPvConfig();
    loadVipConfig();
    loadPaidRoomConfig();
    loadCsConfig();
    loadCsQr();
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    get<{ config: Record<string, string> }>(`/admin/payment-config?provider=${payProvider}`)
      .then((r) => setPayConfig(r.config))
      .catch(() => setPayConfig({}));
  }, [payProvider]);

  const savePayConfig = async () => {
    try {
      const r = await post<{ config: Record<string, string> }>("/admin/payment-config-update", {
        provider: payProvider,
        config: payConfig,
      });
      setPayConfig(r.config);
      loadGateways();
      flash("支付网关配置已保存");
    } catch (e) {
      flash((e as Error).message, false);
    }
  };

  const toggle = async (key: keyof Features) => {
    if (!features) return;
    const next = { ...features, [key]: !features[key] };
    setFeatures(next);
    await post("/admin/features-update", { [key]: next[key] });
  };

  const saveConfig = async () => {
    try {
      await post("/admin/config-update", config);
      flash("配置已保存");
    } catch (e) {
      flash((e as Error).message, false);
    }
  };

  const savePaySettings = async () => {
    setPaySaving(true);
    setPayMsg(null);
    const payload: Record<string, string> = {};
    PAY_KEYS.forEach((k) => {
      payload[k] = (payForm[k] ?? "").trim();
    });

    try {
      await post("/admin/config-update", payload);
    } catch (e) {
      setPayMsg({ text: (e as Error).message || "保存失败", ok: false });
      setPaySaving(false);
      return;
    }

    // 保存后回读一次，确认确实落库而不是仅改了本地 state
    try {
      const confirmed = await fetchPayConfig();
      applyPayConfig(confirmed);
      const diff = PAY_KEYS.filter((k) => (confirmed[k] ?? "") !== payload[k]);
      setPayMsg(
        diff.length === 0
          ? { text: "收款与货币配置已保存，立即生效", ok: true }
          : {
              text: `已提交，但以下字段回读与提交值不一致：${diff.join("、")}（可能是数值被后端归一化，请检查）`,
              ok: false,
            },
      );
    } catch (e) {
      setPayMsg({
        text: `已保存，但重新读取配置失败：${(e as Error).message}，请刷新页面确认`,
        ok: false,
      });
    } finally {
      setPaySaving(false);
    }
  };

  const saveAnn = async () => {
    if (!annTitle.trim() && !annContent.trim() && !confirm("公告标题和内容都为空，确定清空公告？")) return;
    await post("/admin/announcement", { title: annTitle, content: annContent });
    flash("公告已发布");
  };

  /** 1v1 私密通话配置：加载（含进行中通话监看） */
  const loadPvConfig = () => {
    fetchPvConfig()
      .then(setPvForm)
      .catch(() => undefined);
    // 接口直接返回数组（此前按 {items} 解析，列表恒为空）
    get<typeof pvActive>("/admin/pv/active")
      .then((r) => setPvActive(Array.isArray(r) ? r : []))
      .catch(() => setPvActive([]));
  };

  const fetchPvConfig = async () =>
    get<Record<string, string>>("/admin/config").then((r) => {
      const next: Record<string, string> = {};
      PV_KEYS.forEach((k) => {
        next[k] = r[k] ?? "";
      });
      return next;
    });

  const savePvSettings = async () => {
    setPvSaving(true);
    setPvMsg(null);
    const payload: Record<string, string> = {};
    PV_KEYS.forEach((k) => {
      payload[k] = (pvForm[k] ?? "").trim();
    });
    // 档位行序列化为 JSON（过滤空行；minutes ≥ 1）
    payload.pv_packages = JSON.stringify(
      pvPkgRows
        .filter((r) => r.minutes.trim() !== "" && r.coins.trim() !== "")
        .map((r) => ({
          minutes: Math.max(1, Math.floor(Number(r.minutes) || 1)),
          coins: Math.max(1, Math.floor(Number(r.coins) || 1)),
        })),
    );
    try {
      await post("/admin/config-update", payload);
      setPvMsg({ text: "私密通话设置已保存，立即生效", ok: true });
    } catch (e) {
      setPvMsg({ text: (e as Error).message || "保存失败", ok: false });
    } finally {
      setPvSaving(false);
    }
  };

  /** 连麦配置走管理端扁平接口（含 mic_* 键），保存同样提交扁平字符串对象 */
  const fetchMicConfig = async () =>
    get<Record<string, string>>("/admin/config").then((r) => {
      const next: Record<string, string> = {};
      MIC_KEYS.forEach((k) => {
        next[k] = r[k] ?? "";
      });
      return next;
    });

  const loadMicConfig = () => {
    fetchMicConfig()
      .then(setMicForm)
      .catch(() => undefined);
  };

  const saveMicSettings = async () => {
    setMicSaving(true);
    setMicMsg(null);
    const payload: Record<string, string> = {};
    MIC_KEYS.forEach((k) => {
      payload[k] = (micForm[k] ?? "").trim();
    });

    try {
      await post("/admin/config-update", payload);
    } catch (e) {
      setMicMsg({ text: (e as Error).message || "保存失败", ok: false });
      setMicSaving(false);
      return;
    }

    // 保存后回读一次，确认确实落库而不是仅改了本地 state
    try {
      const confirmed = await fetchMicConfig();
      setMicForm(confirmed);
      const diff = MIC_KEYS.filter((k) => (confirmed[k] ?? "") !== payload[k]);
      setMicMsg(
        diff.length === 0
          ? { text: "连麦设置已保存，立即生效", ok: true }
          : {
              text: `已提交，但以下字段回读与提交值不一致：${diff.join("、")}（可能是数值被后端归一化，请检查）`,
              ok: false,
            },
      );
    } catch (e) {
      setMicMsg({
        text: `已保存，但重新读取配置失败：${(e as Error).message}，请刷新页面确认`,
        ok: false,
      });
    } finally {
      setMicSaving(false);
    }
  };

  /** 会员（VIP）配置走管理端扁平接口（含 vip_* / free_trial_* 键），保存同样提交扁平字符串对象 */
  const fetchVipConfig = async () =>
    get<Record<string, string>>("/admin/config").then((r) => {
      const next: Record<string, string> = {};
      VIP_KEYS.forEach((k) => {
        next[k] = r[k] ?? "";
      });
      return next;
    });

  // vip_packages JSON → 档位编辑行（回读/首次加载时同步）
  useEffect(() => {
    try {
      const arr = JSON.parse(vipForm.vip_packages || "[]") as { days?: number; coins?: number; label?: string }[];
      if (Array.isArray(arr) && arr.length > 0) {
        setVipPkgRows(
          arr.map((p) => ({
            days: String(p.days ?? 1),
            coins: String(p.coins ?? 0),
            label: String(p.label ?? ""),
          })),
        );
      }
    } catch {
      /* 解析失败保持现值 */
    }
  }, [vipForm.vip_packages]);

  // pv_packages JSON → PV 时长档位编辑行（回读/首次加载时同步）
  useEffect(() => {
    try {
      const arr = JSON.parse(pvForm.pv_packages || "[]") as { minutes?: number; coins?: number }[];
      if (Array.isArray(arr) && arr.length > 0) {
        setPvPkgRows(
          arr.map((p) => ({
            minutes: String(p.minutes ?? 30),
            coins: String(p.coins ?? 500),
          })),
        );
      }
    } catch {
      /* 解析失败保持现值 */
    }
  }, [pvForm.pv_packages, pvForm.pv_enabled]);

  const loadVipConfig = () => {
    fetchVipConfig()
      .then(setVipForm)
      .catch(() => undefined);
  };

  const saveVipSettings = async () => {
    setVipSaving(true);
    setVipMsg(null);
    const payload: Record<string, string> = {};
    VIP_KEYS.forEach((k) => {
      payload[k] = (vipForm[k] ?? "").trim();
    });
    // 档位行序列化为 JSON（过滤空行；days=0 表示永久会员）
    payload.vip_packages = JSON.stringify(
      vipPkgRows
        .filter((r) => r.days.trim() !== "" && r.coins.trim() !== "")
        .map((r) => ({
          days: Math.max(0, Math.floor(Number(r.days) || 0)),
          coins: Math.max(1, Math.floor(Number(r.coins) || 0)),
          label: r.label.trim() || undefined,
        })),
    );

    try {
      await post("/admin/config-update", payload);
    } catch (e) {
      setVipMsg({ text: (e as Error).message || "保存失败", ok: false });
      setVipSaving(false);
      return;
    }

    // 保存后回读一次，确认确实落库而不是仅改了本地 state
    try {
      const confirmed = await fetchVipConfig();
      setVipForm(confirmed);
      const diff = VIP_KEYS.filter((k) => (confirmed[k] ?? "") !== payload[k]);
      setVipMsg(
        diff.length === 0
          ? { text: "会员设置已保存，立即生效", ok: true }
          : {
              text: `已提交，但以下字段回读与提交值不一致：${diff.join("、")}（可能是数值被后端归一化，请检查）`,
              ok: false,
            },
      );
    } catch (e) {
      setVipMsg({
        text: `已保存，但重新读取配置失败：${(e as Error).message}，请刷新页面确认`,
        ok: false,
      });
    } finally {
      setVipSaving(false);
    }
  };

  /** 付费直播全局开关走管理端扁平接口（paid_room_enabled 键），保存同样提交扁平字符串对象 */
  const fetchPaidRoomConfig = async () =>
    get<Record<string, string>>("/admin/config").then((r) => {
      const next: Record<string, string> = {};
      PAID_ROOM_KEYS.forEach((k) => {
        next[k] = r[k] ?? "";
      });
      return next;
    });

  const loadPaidRoomConfig = () => {
    fetchPaidRoomConfig()
      .then(setPaidRoomForm)
      .catch(() => undefined);
  };

  const savePaidRoomSettings = async () => {
    setPaidRoomSaving(true);
    setPaidRoomMsg(null);
    const payload: Record<string, string> = {};
    PAID_ROOM_KEYS.forEach((k) => {
      payload[k] = (paidRoomForm[k] ?? "").trim();
    });

    try {
      await post("/admin/config-update", payload);
    } catch (e) {
      setPaidRoomMsg({ text: (e as Error).message || "保存失败", ok: false });
      setPaidRoomSaving(false);
      return;
    }

    // 保存后回读一次，确认确实落库而不是仅改了本地 state
    try {
      const confirmed = await fetchPaidRoomConfig();
      setPaidRoomForm(confirmed);
      const diff = PAID_ROOM_KEYS.filter((k) => (confirmed[k] ?? "") !== payload[k]);
      setPaidRoomMsg(
        diff.length === 0
          ? { text: "付费直播设置已保存，立即生效", ok: true }
          : {
              text: `已提交，但以下字段回读与提交值不一致：${diff.join("、")}（可能是数值被后端归一化，请检查）`,
              ok: false,
            },
      );
    } catch (e) {
      setPaidRoomMsg({
        text: `已保存，但重新读取配置失败：${(e as Error).message}，请刷新页面确认`,
        ok: false,
      });
    } finally {
      setPaidRoomSaving(false);
    }
  };

  /** 客服设置走管理端扁平接口（customer_service_qq / customer_service_hours 键），保存同样提交扁平字符串对象 */
  const fetchCsConfig = async () =>
    get<Record<string, string>>("/admin/config").then((r) => {
      const next: Record<string, string> = {};
      CS_KEYS.forEach((k) => {
        next[k] = r[k] ?? "";
      });
      return next;
    });

  const loadCsConfig = () => {
    fetchCsConfig()
      .then(setCsForm)
      .catch(() => undefined);
  };

  const saveCsSettings = async () => {
    setCsSaving(true);
    setCsMsg(null);
    const payload: Record<string, string> = {};
    CS_KEYS.forEach((k) => {
      payload[k] = (csForm[k] ?? "").trim();
    });

    try {
      await post("/admin/config-update", payload);
    } catch (e) {
      setCsMsg({ text: (e as Error).message || "保存失败", ok: false });
      setCsSaving(false);
      return;
    }

    // 保存后回读一次，确认确实落库而不是仅改了本地 state
    try {
      const confirmed = await fetchCsConfig();
      setCsForm(confirmed);
      const diff = CS_KEYS.filter((k) => (confirmed[k] ?? "") !== payload[k]);
      setCsMsg(
        diff.length === 0
          ? { text: "客服设置已保存，立即生效", ok: true }
          : {
              text: `已提交，但以下字段回读与提交值不一致：${diff.join("、")}（可能是数值被后端归一化，请检查）`,
              ok: false,
            },
      );
    } catch (e) {
      setCsMsg({
        text: `已保存，但重新读取配置失败：${(e as Error).message}，请刷新页面确认`,
        ok: false,
      });
    } finally {
      setCsSaving(false);
    }
  };

  /** 客服二维码当前图（/api/cs/qr 302 到静态图；204 = 未上传） */
  const loadCsQr = () => {
    fetch(`${API_BASE}/api/cs/qr`, { method: "HEAD" })
      .then((r) => setCsQrUrl(r.ok && r.status !== 204 ? `${API_BASE}/api/cs/qr?t=${Date.now()}` : ""))
      .catch(() => setCsQrUrl(""));
  };

  const onPickCsQr = async (file: File | undefined) => {
    if (!file) return;
    setCsQrBusy(true);
    setCsMsg(null);
    try {
      await uploadCsQr(file);
      loadCsQr();
      setCsMsg({ text: "客服二维码已上传并启用", ok: true });
    } catch (e) {
      setCsMsg({ text: `客服二维码上传失败：${(e as Error).message}`, ok: false });
    } finally {
      setCsQrBusy(false);
      if (csQrFileRef.current) csQrFileRef.current.value = "";
    }
  };

  return (
    <div>
      <h2>系统设置</h2>
      {msg && <div className={`alert ${msgErr ? "alert-error" : "alert-success"}`}>{msg}</div>}
      <div className="grid grid-2">
        <div className="card">
          <h3>功能开关</h3>
          {features &&
            (
              [
                ["maintenanceEnabled", "维护模式"],
                ["registrationEnabled", "开放注册"],
                ["inviteCodeEnabled", "注册可填邀请码"],
                ["passwordPolicyEnabled", "密码强度策略（≥10 位含大小写/数字/符号；旧账号下次登录核验）"],
                ["recordingEnabled", "录播"],
                ["transcodingEnabled", "转码"],
                ["lotteryEnabled", "抽奖"],
                ["publicListEnabled", "直播广场"],
                ["vodEnabled", "影视库（对用户开放）"],
                ["userSocialEnabled", "用户社交（关注 / 公开主页 / 在线观众）"],
                ["momentsEnabled", "瓜友圈（对用户开放）"],
                ["webrtcPlaybackEnabled", "直播 WebRTC 低延迟播放（关 = 全部走 HLS，可被 CDN 缓存）"],
              ] as const
            ).map(([key, label]) => (
              <label className="flex between" key={key} style={{ padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
                <span>{label}</span>
                <input type="checkbox" checked={!!features[key]} onChange={() => toggle(key)} />
              </label>
            ))}
          <p className="muted small" style={{ margin: "10px 0 12px" }}>
            切换维护模式会自动强制刷新所有在线页面。密码强度策略开启后，新注册 / 改密必须满足
            ≥10 位且含大写字母、小写字母、数字、特殊符号；旧账号没有明文密码，会在下次密码登录时自动核验，
            不达标会被强制改密。排查结果在「用户管理」的密码强度列查看（旧账号显示「待核验」）。
          </p>
          <button
            className="btn btn-sm"
            style={{ width: "100%" }}
            onClick={async () => {
              if (!confirm("确认强制刷新所有在线用户的页面？")) return;
              await post("/admin/broadcast-reload");
              flash("已广播刷新指令，所有在线页面将在 0.5~3.5 秒内刷新");
            }}
          >
            🔄 强制刷新全部在线页面
          </button>
        </div>
        <div className="card">
          <h3>经济配置</h3>
          <div className="field">
            <label>提现手续费（%）</label>
            <input
              className="input"
              value={config.withdrawal_fee ?? ""}
              onChange={(e) => setConfig({ ...config, withdrawal_fee: e.target.value })}
            />
          </div>
          <div className="field">
            <label>最低提现（西瓜币）</label>
            <input
              className="input"
              value={config.min_withdrawal ?? ""}
              onChange={(e) => setConfig({ ...config, min_withdrawal: e.target.value })}
            />
          </div>
          <div className="field">
            <label>提现风控：充值冷静期（小时，0 = 关闭）</label>
            <input
              className="input"
              value={config.withdraw_recharge_cooldown_hours ?? "0"}
              onChange={(e) => setConfig({ ...config, withdraw_recharge_cooldown_hours: e.target.value })}
            />
            <p className="muted small" style={{ margin: "4px 0 0" }}>
              最近 N 小时内充值的币不可提现，用于防范「盗刷充值后立刻提现」。
            </p>
          </div>
          <div className="field">
            <label>提现风控：24 小时提现上限（西瓜币，0 = 不限制）</label>
            <input
              className="input"
              value={config.withdraw_daily_limit ?? "0"}
              onChange={(e) => setConfig({ ...config, withdraw_daily_limit: e.target.value })}
            />
          </div>
          <div className="field">
            <label>管理员单次余额调整上限（西瓜币）</label>
            <input
              className="input"
              value={config.admin_balance_adjust_max ?? "100000"}
              onChange={(e) => setConfig({ ...config, admin_balance_adjust_max: e.target.value })}
            />
            <p className="muted small" style={{ margin: "4px 0 0" }}>
              单次后台调整余额的绝对值上限；调整 1000 币及以上必须填写原因。受限管理员不能给自己加币。
            </p>
          </div>
          <p className="muted small" style={{ margin: "4px 0 12px" }}>
            提现金额按「充值比例」折算成人民币（币 ÷ 比例 = 元），手续费按百分比扣除；
            比例变更不影响已提交的申请。充值比例与货币名称/符号/图标在下方「收款与货币」卡配置。
          </p>
          <button className="btn btn-primary" onClick={saveConfig}>
            保存配置
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>站点与 OAuth 登录</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            保存在数据库并即时生效，优先于环境变量；留空表示回退环境变量默认值。
            除 REDIS_URL / JWT_SECRET / PORT 等启动必需项外，业务配置均可在此设置。
          </p>
          {SITE_FIELDS.map((f) => (
            <div className="field" key={f.key} style={{ maxWidth: 520 }}>
              <label>{f.label}</label>
              <input
                className="input"
                value={config[f.key] ?? ""}
                placeholder={f.placeholder}
                spellCheck={false}
                onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })}
              />
            </div>
          ))}
          <h4 style={{ margin: "16px 0 8px", fontSize: 14 }}>域名导航页</h4>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            用导航域名（部署时 --nav-domain 指定）打开首页会先显示导航页：首用域名排第一，下面是备用域名和收藏域名，
            无操作则倒计时自动进首用域名，页面上有操作就取消。备用域名与上面的「App 备用域名」是同一份；保存后导航页 10 秒内更新。
          </p>
          {NAV_FIELDS.map((f) => (
            <div className="field" key={f.key} style={{ maxWidth: 520 }}>
              <label>{f.label}</label>
              <input
                className="input"
                value={config[f.key] ?? ""}
                placeholder={f.placeholder}
                spellCheck={false}
                onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })}
              />
            </div>
          ))}
          <h4 style={{ margin: "16px 0 8px", fontSize: 14 }}>邀请码推广短链（跳跳猫）</h4>
          <div className="grid grid-3">
            <div className="field">
              <label>短链接口地址</label>
              <input
                className="input"
                value={config.invite_short_api_base ?? ""}
                placeholder="http://jump:3000（同 compose 内的跳跳猫服务；留空读 .env）"
                spellCheck={false}
                onChange={(e) => setConfig({ ...config, invite_short_api_base: e.target.value })}
              />
            </div>
            <div className="field">
              <label>API 密钥（跳跳猫后台「API 与 MCP」创建，需勾选 urls:write 和 urls:read）</label>
              <input
                className="input"
                type="password"
                value={config.invite_short_api_key ?? ""}
                placeholder="留空读 .env 的 INVITE_SHORT_API_KEY"
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setConfig({ ...config, invite_short_api_key: e.target.value })}
              />
            </div>
            <div className="field">
              <label>入口域名（需已在跳跳猫域名池里）</label>
              <input
                className="input"
                value={config.invite_short_entry_domain ?? ""}
                placeholder="入口池里带前缀的完整主机，如 go.dxgvip1.lol"
                spellCheck={false}
                onChange={(e) => setConfig({ ...config, invite_short_entry_domain: e.target.value })}
              />
            </div>
          </div>
          <p className="muted small" style={{ margin: "0 0 10px" }}>
            配置后，邀请码的复制链接 / 二维码会优先由跳跳猫生成短链；未配置、接口失败或短链失效时自动改用长链
            /register?invite=码。也可在 .env 设 INVITE_SHORT_API_BASE / INVITE_SHORT_API_KEY / INVITE_SHORT_ENTRY_DOMAIN。
          </p>
          <h4 style={{ margin: "16px 0 8px", fontSize: 14 }}>OAuth 第三方登录</h4>
          <div className="grid grid-3">
            {OAUTH_FIELDS.map((f) => (
              <div className="field" key={f.key}>
                <label>{f.label}</label>
                <input
                  className="input"
                  value={config[f.key] ?? ""}
                  placeholder={f.placeholder}
                  spellCheck={false}
                  onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })}
                />
              </div>
            ))}
          </div>
          <button className="btn btn-primary" onClick={saveConfig}>
            保存站点与登录配置
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>影视 · 视频上传</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            管理员在「🎬 视频库」上传/导入本地视频的限制。视频文件存在服务器的 videos 目录（独立数据卷，体量大，
            不在每日备份里，要备份请单独打包）；需要转码的视频要预留约 2 倍原文件大小的临时空间。保存后立即生效。
          </p>
          <div className="grid grid-3">
            <div className="field">
              <label>单个视频大小上限（MB，默认 5120 即 5GB）</label>
              <input
                className="input"
                value={config.vod_upload_max_mb ?? ""}
                placeholder="5120"
                inputMode="numeric"
                onChange={(e) => setConfig({ ...config, vod_upload_max_mb: e.target.value })}
              />
            </div>
            <div className="field">
              <label>上传的视频不是通用格式时</label>
              <select
                className="select"
                value={config.vod_upload_transcode ?? ""}
                onChange={(e) => setConfig({ ...config, vod_upload_transcode: e.target.value })}
              >
                <option value="auto">自动转成 MP4（H.264，网页 / App 都能播）</option>
                <option value="off">不转换（直接判为失败，提示换格式后重传）</option>
              </select>
            </div>
          </div>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            通用格式（MP4/MOV 里的 H.264 + AAC、WebM）不用转换，处理只要几秒；MKV / FLV / AVI 里的 H.264 只重新封装、不损画质；
            其它编码（HEVC / MPEG-4 等）在「自动」模式下会转成 MP4，耗时取决于服务器性能。
          </p>
          <button className="btn btn-primary" onClick={saveConfig}>
            保存视频上传配置
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>直播流服务</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            切换只影响<b>新建房间</b>；已有房间沿用创建时的服务，推流/播放不受影响。
            自建（MediaMTX）走本机 RTMP :1935 + 同源 /hls 播放；Mux 推流到
            rtmps://global-live.mux.com，播放走 stream.mux.com，需填 Access Token。
          </p>
          <div className="grid grid-3">
            <div className="field">
              <label>服务提供方</label>
              <select
                className="select"
                value={config.stream_provider ?? ""}
                onChange={(e) => setConfig({ ...config, stream_provider: e.target.value })}
              >
                <option value="">（跟随环境变量，默认自建）</option>
                <option value="selfhosted">自建 MediaMTX</option>
                <option value="mux">Mux</option>
              </select>
            </div>
            <div className="field">
              <label>Mux Token ID</label>
              <input
                className="input"
                value={config.mux_token_id ?? ""}
                spellCheck={false}
                onChange={(e) => setConfig({ ...config, mux_token_id: e.target.value })}
              />
            </div>
            <div className="field">
              <label>Mux Token Secret</label>
              <input
                className="input"
                type="password"
                value={config.mux_token_secret ?? ""}
                spellCheck={false}
                onChange={(e) => setConfig({ ...config, mux_token_secret: e.target.value })}
              />
            </div>
          </div>
          <button className="btn btn-primary" onClick={saveConfig}>
            保存直播流配置
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>支付网关</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            各通道相互独立，可同时启用任意多个；配置保存在服务端并即时生效，优先于环境变量；
            <strong>停用的通道用户端不再显示，也不能用它下单</strong>。密钥回显为掩码，留空提交表示清除（回退环境变量）。
          </p>
          {gateways.length > 0 && (
            <div className="flex wrap" style={{ gap: 6, marginBottom: 14 }}>
              {gateways.filter((g) => g.provider !== "mock").map((g) => (
                <span
                  key={g.provider}
                  className={`badge ${g.configured && g.enabled ? "badge-ok" : g.configured ? "badge-warn" : ""}`}
                >
                  {PAY_PROVIDERS.find((p) => p.value === g.provider)?.label ?? g.provider}{" "}
                  {g.configured && g.enabled ? "启用中" : g.configured ? "已停用" : "未配置"}
                </span>
              ))}
            </div>
          )}
          <div className="field" style={{ maxWidth: 260 }}>
            <label>通道</label>
            <select
              className="select"
              value={payProvider}
              onChange={(e) => setPayProvider(e.target.value)}
            >
              {PAY_PROVIDERS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
          {payProvider === "localpay" && (
            <p className="muted small" style={{ margin: "0 0 12px" }}>
              该通道的商户号 / 密钥 / 通道编码 / API Key 只在 .env 的 LOCALPAY_* 里配置（服务端与
              pay-local-api 共用同一份），这里只控制启停。
            </p>
          )}
          {Object.keys(PAY_FIELD_LABELS[payProvider] ?? {}).length > 0 && (
            <div className="grid grid-3">
              {Object.entries(PAY_FIELD_LABELS[payProvider] ?? {}).map(([field, label]) => (
                <div className="field" key={field}>
                  <label>{label}</label>
                  <input
                    className="input"
                    type={PAY_SECRET_FIELDS.has(field) ? "password" : "text"}
                    value={payConfig[field] ?? ""}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(e) => setPayConfig({ ...payConfig, [field]: e.target.value })}
                  />
                </div>
              ))}
            </div>
          )}
          <label className="switch" style={{ margin: "4px 0 16px" }}>
            <input
              type="checkbox"
              checked={payConfig.enabled !== "false"}
              onChange={(e) =>
                setPayConfig({ ...payConfig, enabled: e.target.checked ? "true" : "false" })
              }
            />
            <span className="track" />
            启用该通道（停用后用户端不显示、不能下单；已有订单的回调 / 查单不受影响）
          </label>
          <button className="btn btn-primary" onClick={savePayConfig}>
            保存通道配置
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>收款与货币</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            用于「人工转账」充值：用户扫收款码转账并在备注里填写订单备注码，管理员在充值审核中确认到账。
            收款码在下方直接上传替换，不再手填图片路径；新图自动启用并同步到充值页，立即生效。
          </p>
          {payMsg && (
            <div className={`alert ${payMsg.ok ? "alert-success" : "alert-error"}`}>{payMsg.text}</div>
          )}
          <div className="grid grid-2">
            <QrCard channel="alipay" title="支付宝收款码" />
            <QrCard channel="wechat" title="微信收款码" />
          </div>
          <p className="muted small" style={{ margin: "4px 0 12px" }}>
            能力提示：个人收款码是否被风控/限额无法从服务端探测（微信/支付宝不提供查询接口），
            「检测当前收款码」做的是文件与配置健康检查；真正的到账以充值审核为准。建议上传多张备图轮换。
          </p>
          <div className="field">
            <label>转账提示语</label>
            <textarea
              className="input"
              value={payForm.manual_pay_tip ?? ""}
              placeholder="转账时请在备注里填写订单备注码，到账后由管理员确认。"
              onChange={(e) => setPayForm({ ...payForm, manual_pay_tip: e.target.value })}
            />
          </div>
          <div className="grid grid-3">
            <div className="field">
              <label>充值比例（1 元 = N 币）</label>
              <input
                className="input"
                inputMode="decimal"
                value={payForm.gift_coin_ratio ?? ""}
                placeholder="100"
                onChange={(e) => setPayForm({ ...payForm, gift_coin_ratio: e.target.value })}
              />
            </div>
            <div className="field">
              <label>货币名称</label>
              <input
                className="input"
                value={payForm.currency_name ?? ""}
                placeholder="西瓜币"
                onChange={(e) => setPayForm({ ...payForm, currency_name: e.target.value })}
              />
            </div>
            <div className="field">
              <label>货币符号</label>
              <input
                className="input"
                value={payForm.currency_symbol ?? ""}
                placeholder="SC"
                onChange={(e) => setPayForm({ ...payForm, currency_symbol: e.target.value })}
              />
            </div>
            <div className="field">
              <label>货币图标地址</label>
              <input
                className="input"
                value={payForm.currency_icon ?? ""}
                placeholder="/assets/coin.svg"
                spellCheck={false}
                onChange={(e) => setPayForm({ ...payForm, currency_icon: e.target.value })}
              />
              <ImagePreview src={payForm.currency_icon ?? ""} alt="货币图标预览" width={28} />
            </div>
            <div className="field">
              <label>App 端展示该货币概念</label>
              <select
                className="select"
                value={payForm.currency_app_visible === "true" ? "true" : "false"}
                onChange={(e) =>
                  setPayForm({ ...payForm, currency_app_visible: e.target.value })
                }
              >
                <option value="false">不展示（隐藏币名/图标，仅显示元）</option>
                <option value="true">展示</option>
              </select>
            </div>
          </div>
          <button className="btn btn-primary" onClick={savePaySettings} disabled={paySaving}>
            {paySaving ? "保存中…" : "保存收款与货币配置"}
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>🎙️ 连麦设置</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            付费连麦：观众支付「连麦价格」后可上麦；每房间最多「最大麦位数」人同时连麦。保存后立即生效。
          </p>
          {micMsg && (
            <div className={`alert ${micMsg.ok ? "alert-success" : "alert-error"}`}>{micMsg.text}</div>
          )}
          <div className="grid grid-3">
            <div className="field">
              <label>是否开启连麦</label>
              <select
                className="select"
                value={micForm.mic_enabled === "true" ? "true" : "false"}
                onChange={(e) => setMicForm({ ...micForm, mic_enabled: e.target.value })}
              >
                <option value="false">关闭</option>
                <option value="true">开启</option>
              </select>
            </div>
            <div className="field">
              <label>连麦价格（币/次）</label>
              <input
                className="input"
                type="number"
                min={0}
                inputMode="numeric"
                value={micForm.mic_price_coins ?? ""}
                placeholder="100"
                onChange={(e) => setMicForm({ ...micForm, mic_price_coins: e.target.value })}
              />
            </div>
            <div className="field">
              <label>最大麦位数</label>
              <input
                className="input"
                type="number"
                min={1}
                max={6}
                inputMode="numeric"
                value={micForm.mic_max_seats ?? ""}
                placeholder="3"
                onChange={(e) => setMicForm({ ...micForm, mic_max_seats: e.target.value })}
              />
            </div>
          </div>
          <button className="btn btn-primary" onClick={saveMicSettings} disabled={micSaving}>
            {micSaving ? "保存中…" : "保存连麦设置"}
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>📞 1v1 私密视频通话设置</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            观众可与主播发起私密视频通话（档位计费一次性扣费；拒绝全额退款）。通话内容仅双方与管理后台可见。
            通话接通后自动录制双方两路画面到服务器，可在「私密通话录像」页回看 / 下载（仅持有「监看私密通话」权限的管理员与通话双方可看）。
            时长档位为 JSON 数组（[{"{"}"minutes":通话分钟,"coins":整档价格{"}"}]，可增删改，保存后立即生效）。
          </p>
          {pvMsg && (
            <div className={`alert ${pvMsg.ok ? "alert-success" : "alert-error"}`}>{pvMsg.text}</div>
          )}
          <div className="grid grid-2">
            <div className="field">
              <label>是否开启私密通话</label>
              <select
                className="select"
                value={pvForm.pv_enabled === "true" ? "true" : "false"}
                onChange={(e) => setPvForm({ ...pvForm, pv_enabled: e.target.value })}
              >
                <option value="false">关闭</option>
                <option value="true">开启</option>
              </select>
            </div>
            <div className="field" style={{ gridColumn: "1 / -1" }}>
              <label>通话时长档位（用户发起时可选；分钟 ≥ 1，价格 = 整档一次性扣费）</label>
              <div style={{ display: "grid", gap: 8 }}>
                {pvPkgRows.map((row, i) => (
                  <div key={i} className="flex" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <input
                      className="input"
                      style={{ width: 130 }}
                      type="number"
                      min={1}
                      inputMode="numeric"
                      placeholder="分钟"
                      value={row.minutes}
                      onChange={(e) =>
                        setPvPkgRows(pvPkgRows.map((r, j) => (j === i ? { ...r, minutes: e.target.value } : r)))
                      }
                    />
                    <input
                      className="input"
                      style={{ width: 130 }}
                      type="number"
                      min={1}
                      inputMode="numeric"
                      placeholder="价格（币）"
                      value={row.coins}
                      onChange={(e) =>
                        setPvPkgRows(pvPkgRows.map((r, j) => (j === i ? { ...r, coins: e.target.value } : r)))
                      }
                    />
                    <span className="muted small">分钟档 · 整档 {row.coins || "?"} 币</span>
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() => setPvPkgRows(pvPkgRows.filter((_, j) => j !== i))}
                      title="删除该档位"
                    >
                      🗑
                    </button>
                  </div>
                ))}
                <button
                  className="btn btn-sm"
                  onClick={() => setPvPkgRows([...pvPkgRows, { minutes: "", coins: "" }])}
                >
                  ＋ 新增档位
                </button>
              </div>
            </div>
          </div>
          <button className="btn btn-primary" onClick={savePvSettings} disabled={pvSaving}>
            {pvSaving ? "保存中…" : "保存私密通话设置"}
          </button>

          <div style={{ marginTop: 14 }}>
            <div className="flex between" style={{ marginBottom: 6 }}>
              <p className="muted small" style={{ margin: 0 }}>
                进行中的通话（监看仅后台可见；监看凭据 60 秒有效，画面中断点右侧刷新）：
              </p>
              <button className="btn btn-sm btn-ghost" onClick={() => void loadPvConfig()}>
                ↻ 刷新
              </button>
            </div>
            {pvActive.length === 0 ? (
              <p className="muted small" style={{ margin: 0 }}>暂无</p>
            ) : (
              <div style={{ display: "grid", gap: 10 }}>
                {pvActive.map((c) => (
                  <div key={c.callId} style={{ fontSize: 12 }}>
                    <div>
                      房间 {c.roomId} · {c.userName}（发起者）· {c.minutes} 分钟档 ·{" "}
                      {c.status === "active" ? "通话中" : "待审批"}
                    </div>
                    {c.status === "active" && c.callerPlaybackUrl ? (
                      <div className="flex" style={{ gap: 8, marginTop: 6 }}>
                        <div style={{ flex: 1, minWidth: 0, maxWidth: 340 }}>
                          <div className="muted">发起者摄像头</div>
                          <Player src={c.callerPlaybackUrl} />
                        </div>
                        {c.ownerPlaybackUrl ? (
                          <div style={{ flex: 1, minWidth: 0, maxWidth: 340 }}>
                            <div className="muted">主播摄像头</div>
                            <Player src={c.ownerPlaybackUrl} />
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>👑 会员设置</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            会员（VIP）：五档任选（1/3/7/30 天与永久会员），每档价格均可在下方「会员档位」中自定义，保存后立即生效。
          </p>
          {vipMsg && (
            <div className={`alert ${vipMsg.ok ? "alert-success" : "alert-error"}`}>{vipMsg.text}</div>
          )}
          <div className="grid grid-2">
            <div className="field">
              <label>是否开启会员</label>
              <select
                className="select"
                value={vipForm.vip_enabled === "true" ? "true" : "false"}
                onChange={(e) => setVipForm({ ...vipForm, vip_enabled: e.target.value })}
              >
                <option value="false">关闭</option>
                <option value="true">开启</option>
              </select>
            </div>
            <div className="field">
              <label>免费试用（秒）</label>
              <input
                className="input"
                type="number"
                min={0}
                inputMode="numeric"
                value={vipForm.free_trial_seconds ?? ""}
                placeholder="60"
                onChange={(e) => setVipForm({ ...vipForm, free_trial_seconds: e.target.value })}
              />
            </div>
            <div className="field">
              <label>试看范围</label>
              <select
                className="select"
                value={vipForm.trial_scope === "room" ? "room" : "site"}
                onChange={(e) => setVipForm({ ...vipForm, trial_scope: e.target.value })}
              >
                <option value="site">全站累计（所有直播间共用一段试看，换房间不重新计时）</option>
                <option value="room">每个直播间单独计算</option>
              </select>
            </div>
          </div>
          <div className="field">
            <label>会员档位（用户购买时可选；天数填 0 = 永久会员）</label>
            <div style={{ display: "grid", gap: 8 }}>
              {vipPkgRows.map((row, i) => (
                <div key={i} className="flex" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <input
                    className="input"
                    style={{ width: 110 }}
                    type="number"
                    min={0}
                    inputMode="numeric"
                    placeholder="天数(0=永久)"
                    value={row.days}
                    onChange={(e) =>
                      setVipPkgRows(vipPkgRows.map((r, j) => (j === i ? { ...r, days: e.target.value } : r)))
                    }
                  />
                  <input
                    className="input"
                    style={{ width: 120 }}
                    type="number"
                    min={1}
                    inputMode="numeric"
                    placeholder="价格（币）"
                    value={row.coins}
                    onChange={(e) =>
                      setVipPkgRows(vipPkgRows.map((r, j) => (j === i ? { ...r, coins: e.target.value } : r)))
                    }
                  />
                  <input
                    className="input"
                    style={{ width: 140 }}
                    placeholder="标签（可选）"
                    value={row.label}
                    onChange={(e) =>
                      setVipPkgRows(vipPkgRows.map((r, j) => (j === i ? { ...r, label: e.target.value } : r)))
                    }
                  />
                  {row.days === "0" && (
                    <span className="badge badge-ok" style={{ marginLeft: 4 }}>
                      永久会员
                    </span>
                  )}
                  <button
                    className="btn btn-sm btn-danger"
                    onClick={() => setVipPkgRows(vipPkgRows.filter((_, j) => j !== i))}
                    title="删除该档位"
                  >
                    🗑
                  </button>
                </div>
              ))}
              <button
                className="btn btn-sm"
                onClick={() => setVipPkgRows([...vipPkgRows, { days: "", coins: "", label: "" }])}
              >
                ＋ 新增档位
              </button>
            </div>
          </div>
          <button className="btn btn-primary" onClick={saveVipSettings} disabled={vipSaving}>
            {vipSaving ? "保存中…" : "保存会员设置"}
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>💰 付费直播设置</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            付费直播总开关：关闭后主播无法开启房间付费直播（paid-toggle 返回 403），已开启的房间建议同时口头通知关闭。保存后立即生效。
          </p>
          {paidRoomMsg && (
            <div className={`alert ${paidRoomMsg.ok ? "alert-success" : "alert-error"}`}>
              {paidRoomMsg.text}
            </div>
          )}
          <div className="grid grid-2">
            <div className="field">
              <label>是否开放付费直播</label>
              <select
                className="select"
                value={paidRoomForm.paid_room_enabled === "true" ? "true" : "false"}
                onChange={(e) =>
                  setPaidRoomForm({ ...paidRoomForm, paid_room_enabled: e.target.value })
                }
              >
                <option value="false">关闭（主播侧不可开启付费直播）</option>
                <option value="true">开放（主播可在开播设置中开启按分钟计费）</option>
              </select>
            </div>
          </div>
          <button className="btn btn-primary" onClick={savePaidRoomSettings} disabled={paidRoomSaving}>
            {paidRoomSaving ? "保存中…" : "保存付费直播设置"}
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>💬 客服设置</h3>
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            全站右下角客服悬浮窗展示的 QQ 号、工作时间与客服二维码。保存后立即生效。
          </p>
          {csMsg && (
            <div className={`alert ${csMsg.ok ? "alert-success" : "alert-error"}`}>{csMsg.text}</div>
          )}
          <div className="grid grid-2">
            <div>
              <div className="field">
                <label>客服 QQ 号</label>
                <input
                  className="input"
                  value={csForm.customer_service_qq ?? ""}
                  placeholder="如 88888888"
                  inputMode="numeric"
                  onChange={(e) => setCsForm({ ...csForm, customer_service_qq: e.target.value })}
                />
              </div>
              <div className="field">
                <label>工作时间</label>
                <input
                  className="input"
                  value={csForm.customer_service_hours ?? ""}
                  placeholder="9:00-24:00"
                  onChange={(e) => setCsForm({ ...csForm, customer_service_hours: e.target.value })}
                />
              </div>
            </div>
            <div className="field">
              <label>客服二维码（可选；不上传则用 QQ 号自动生成）</label>
              <div style={{ display: "flex", gap: 12, alignItems: "flex-start", marginTop: 4 }}>
                <div
                  style={{
                    width: 120,
                    height: 120,
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    overflow: "hidden",
                  }}
                >
                  {csQrUrl ? (
                    <img
                      key={csQrUrl}
                      src={csQrUrl}
                      alt="客服二维码当前图片"
                      width={118}
                      style={{ objectFit: "contain" }}
                      onError={(e) => {
                        (e.target as HTMLImageElement).style.display = "none";
                      }}
                    />
                  ) : (
                    <span className="muted small">未上传<br />（用 QQ 生成）</span>
                  )}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <input
                    ref={csQrFileRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    style={{ display: "none" }}
                    onChange={(e) => void onPickCsQr(e.target.files?.[0])}
                  />
                  <button
                    className="btn btn-primary"
                    disabled={csQrBusy}
                    onClick={() => csQrFileRef.current?.click()}
                  >
                    {csQrBusy ? "上传中…" : "上传/替换客服二维码"}
                  </button>
                  <span className="muted small">支持 png / jpeg / webp，≤ 2MB</span>
                </div>
              </div>
            </div>
          </div>
          <button className="btn btn-primary" onClick={saveCsSettings} disabled={csSaving}>
            {csSaving ? "保存中…" : "保存客服设置"}
          </button>
        </div>
        <div className="card" style={{ gridColumn: "1 / -1" }}>
          <h3>系统公告</h3>
          <div className="field">
            <label>标题</label>
            <input className="input" value={annTitle} onChange={(e) => setAnnTitle(e.target.value)} />
          </div>
          <div className="field">
            <label>内容</label>
            <textarea className="input" value={annContent} onChange={(e) => setAnnContent(e.target.value)} />
          </div>
          <button className="btn btn-primary" onClick={saveAnn}>
            发布公告
          </button>
        </div>
      </div>
    </div>
  );
}

import { getBizConfig } from "./config-store";
import { getInviteCode, setInviteShortUrl, clearInviteShortUrl } from "./invite-store";

export interface InviteShortConfig {
  base: string;
  key: string;
  entryDomain: string;
}

/** 邀请短链配置：优先用后台「系统设置」保存的值，没填时回落到 .env（INVITE_SHORT_API_*） */
export async function getInviteShortConfig(): Promise<InviteShortConfig> {
  const cfg = await getBizConfig();
  return {
    base: String(cfg.invite_short_api_base || process.env.INVITE_SHORT_API_BASE || "")
      .trim()
      .replace(/\/+$/, ""),
    key: String(cfg.invite_short_api_key || process.env.INVITE_SHORT_API_KEY || "").trim(),
    entryDomain: String(
      cfg.invite_short_entry_domain || process.env.INVITE_SHORT_ENTRY_DOMAIN || "",
    )
      .trim()
      .toLowerCase(),
  };
}

function isHttpUrl(v: unknown): v is string {
  if (typeof v !== "string" || !v) return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

async function createViaJump(cfg: InviteShortConfig, code: string, longUrl: string): Promise<{ url: string; id: string }> {
  if (!isHttpUrl(cfg.base)) throw new Error("未配置短链接口地址");
  if (!cfg.key) throw new Error("未配置短链 API 密钥");
  if (!cfg.entryDomain) throw new Error("未配置短链入口域名");
  const res = await fetch(`${cfg.base}/api/v1/urls`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: `邀请码 ${code}`,
      link: longUrl,
      note: `大西瓜注册邀请码 ${code}`,
      entry_domain: cfg.entryDomain,
    }),
    signal: AbortSignal.timeout(6000),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* 非 JSON 响应 */
  }
  if (!res.ok) {
    const err = (json.error as { message?: string } | undefined)?.message;
    throw new Error(err || `短链接口 HTTP ${res.status}`);
  }
  const body = (json.data && typeof json.data === "object" ? json.data : json) as Record<string, unknown>;
  const shortUrl = body.short_url;
  const id = body.id != null ? String(body.id) : "";
  if (!isHttpUrl(shortUrl)) throw new Error("短链接口未返回可用短链");
  if (body.entry_pooled === false) throw new Error("入口域名尚未加入跳跳猫域名池");
  return { url: shortUrl, id };
}

/** 探测短链是否还能打开：跟随重定向会暴露目标，这里只看短链自身是否返回 2xx/3xx */
async function probeShortUrl(shortUrl: string): Promise<boolean> {
  if (!isHttpUrl(shortUrl)) return false;
  try {
    const res = await fetch(shortUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
      headers: { "User-Agent": "daxigua-invite-link-check/1.0" },
    });
    return res.status >= 200 && res.status < 400;
  } catch {
    return false;
  }
}

/** 已保存短链是否还有效：优先问跳跳猫接口（容器内可达）；接口查不到再探测短链本身 */
async function storedShortValid(
  cfg: InviteShortConfig,
  record: { shortUrl: string | null; shortUrlId: string | null },
): Promise<boolean> {
  if (!record.shortUrl) return false;
  if (record.shortUrlId && isHttpUrl(cfg.base) && cfg.key) {
    try {
      const res = await fetch(`${cfg.base}/api/v1/urls/${encodeURIComponent(record.shortUrlId)}`, {
        headers: { Authorization: `Bearer ${cfg.key}` },
        signal: AbortSignal.timeout(4000),
      });
      if (res.status === 404) return false;
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const view = (body.data && typeof body.data === "object" ? body.data : body) as Record<
          string,
          unknown
        >;
        if (view.short_url !== undefined) {
          return isHttpUrl(view.short_url) && view.entry_pooled !== false;
        }
      }
    } catch {
      /* 接口不通时继续探测短链本身 */
    }
  }
  return probeShortUrl(record.shortUrl);
}

/**
 * 给邀请码取推广链接：优先已保存且可用的短链；没有则调跳跳猫新建；任何一步失败都回落长链。
 * 短链失效（接口 404 / 探测失败）时会清掉旧短链记录，下次再试。
 */
export async function resolveInviteLink(
  code: string,
  longUrl: string,
  opts: { refresh?: boolean; targetUrl?: string } = {},
): Promise<{ url: string; kind: "short" | "long"; reason?: string }> {
  const record = await getInviteCode(code);
  if (!record) return { url: longUrl, kind: "long" };
  let lastReason = "";
  const cfg = await getInviteShortConfig();

  if (record.shortUrl && !opts.refresh) {
    if (await storedShortValid(cfg, record)) {
      return { url: record.shortUrl, kind: "short" };
    }
    lastReason = "短链已失效";
    await clearInviteShortUrl(code).catch(() => undefined);
  }

  try {
    const made = await createViaJump(cfg, code, opts.targetUrl || longUrl);
    await setInviteShortUrl(code, made.url, made.id);
    return { url: made.url, kind: "short" };
  } catch (e) {
    const msg = (e as Error)?.message || "短链服务不可用";
    return { url: longUrl, kind: "long", reason: lastReason || msg };
  }
}

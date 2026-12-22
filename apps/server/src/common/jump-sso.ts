import { randomUUID } from "crypto";
import { config } from "../config/config";
import { signJwt, verifyJwt } from "./jwt";
import { redis } from "./redis";

/**
 * 跳跳猫后台免二次登录（方案 3）：
 * 只有大西瓜超管能拿一次性 SSO 登录链接；跳跳猫容器拿链接里的 token 回调大西瓜内部接口校验，
 * 校验通过后建立跳跳猫自己的后台会话。跳跳猫的普通账号密码登录被禁用（JUMP_SSO_REQUIRED=1）。
 */
const SSO_SCOPE = "jump_sso";
/** 登录链接有效期（秒）：点击后 60 秒内要用掉 */
const SSO_TTL_S = 60;
const SSO_KEY_PREFIX = "jump_sso:";

/** 生成一次性登录 token：Redis 里登记 jti，校验时只能用一次（校验通过即删除） */
export async function createJumpSsoToken(adminId: string): Promise<string> {
  const jti = randomUUID();
  const token = await signJwt({ sub: adminId, scope: SSO_SCOPE, jti }, SSO_TTL_S);
  await redis().set(`${SSO_KEY_PREFIX}${jti}`, "1", "EX", SSO_TTL_S + 60);
  return token;
}

/** 校验并消费一次性登录 token（跳跳猫容器回调内部接口时调用） */
export async function consumeJumpSsoToken(token: string): Promise<boolean> {
  const payload = await verifyJwt(String(token ?? ""));
  if (!payload || payload.scope !== SSO_SCOPE || !payload.sub) return false;
  const jti = typeof payload.jti === "string" ? payload.jti : "";
  if (!jti) return false;
  const r = redis();
  const key = `${SSO_KEY_PREFIX}${jti}`;
  const hit = await r.get(key);
  if (!hit) return false;
  await r.del(key);
  return true;
}

/** 跳跳猫后台一次性登录链接：基于后台地址拼 /admin/sso?token=... */
export function buildJumpSsoUrl(token: string): string {
  if (!config.jumpAdminUrl) return "";
  const base = config.jumpAdminUrl.replace(/\/+$/, "");
  const adminBase = base.endsWith("/admin") ? base : `${base}/admin`;
  return `${adminBase}/sso?token=${encodeURIComponent(token)}`;
}

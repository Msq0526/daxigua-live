import { Keys } from "@starlive/shared";
import { redis } from "./redis";

/**
 * 用户社交总开关（后台「功能开关 → 用户社交」）。
 * 默认关闭（fail-closed）：关着时关注、公开主页、在线观众头像不对外，
 * 弹幕昵称对普通观众打码（B 方案：保留首字 + 星号），房主与管理员仍看完整昵称。
 * 1v1 私密通话不受这个开关控制，继续由 pv_enabled 管。
 */
export async function isUserSocialEnabled(): Promise<boolean> {
  try {
    const raw = await redis().hget(Keys.systemFeatures, "userSocialEnabled");
    return raw === "true" || raw === "1";
  } catch {
    return false;
  }
}

/** 昵称打码（B 方案）：游客_abcd → 游客_***；张三 → 张***；单字保留首字 */
export function maskNickname(name: string | undefined | null): string {
  const s = String(name ?? "").trim();
  if (!s) return "***";
  if (s.startsWith("游客_")) return "游客_***";
  const chars = Array.from(s);
  return `${chars[0]}***`;
}

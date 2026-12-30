import { Keys, PASSWORD_POLICY_DEFAULT_ENABLED } from "@starlive/shared";
import { redis } from "./redis";

/**
 * 密码强度策略开关：默认关闭（兼容老用户 / 老客户端），由后台「功能开关」打开。
 * AuthService（注册 / 登录 / 改密）与 AdminService（管理员重置密码）共用。
 */
export async function isPasswordPolicyEnabled(): Promise<boolean> {
  const raw = await redis().hget(Keys.systemFeatures, "passwordPolicyEnabled");
  if (raw === undefined || raw === null) return PASSWORD_POLICY_DEFAULT_ENABLED;
  return raw === "true" || raw === "1";
}

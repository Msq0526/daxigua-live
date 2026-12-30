/**
 * 密码强度策略：默认关闭，管理后台「功能开关」打开后生效。
 * 开启后，注册 / 改密 / 管理员重置密码必须满足：
 *   长度 ≥ 10 且同时包含英文大写字母、英文小写字母、数字、特殊符号。
 *
 * 旧账号没有明文密码可回溯，所以只能在用户下次密码登录时核验；
 * 不达标会返回 ErrorCode.PASSWORD_CHANGE_REQUIRED，客户端引导用户先改密。
 */
export const PASSWORD_POLICY_MIN_LENGTH = 10;
export const PASSWORD_POLICY_DEFAULT_ENABLED = false;
export const PASSWORD_POLICY_HINT =
  "至少 10 位，且同时包含大写字母、小写字母、数字和特殊符号";

export interface PasswordPolicyChecks {
  length: boolean;
  lower: boolean;
  upper: boolean;
  digit: boolean;
  special: boolean;
}

export function passwordPolicyChecks(password: string): PasswordPolicyChecks {
  const pw = password ?? "";
  return {
    length: pw.length >= PASSWORD_POLICY_MIN_LENGTH,
    lower: /[a-z]/.test(pw),
    upper: /[A-Z]/.test(pw),
    digit: /[0-9]/.test(pw),
    // 空白不算特殊符号；非 ASCII 字母 / 符号按特殊字符计
    special: /[^A-Za-z0-9\s]/.test(pw),
  };
}

export function passwordMeetsPolicy(password: string): boolean {
  const c = passwordPolicyChecks(password);
  return c.length && c.lower && c.upper && c.digit && c.special;
}

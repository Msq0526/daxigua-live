/** 注册接口真正接受的字段（POST /api/auth/register 的请求体） */
export interface RegisterInput {
  username: string;
  password: string;
  email?: string;
  emailCode?: string;
  /** 选填：后台生成的邀请码（见 common/invite-store） */
  inviteCode?: string;
}

/**
 * 从请求体里只取注册用的五个字段，其余一律丢弃。
 * 服务层的注册流程里还有只给首装向导用的开关（跳过邮箱验证码）。早先控制器把请求体原样透传，
 * 外面的人在请求体里带上同名键就能跳过验证码——所以这里必须是白名单。
 */
export function pickRegisterInput(body: unknown): RegisterInput {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const required = (v: unknown) => (typeof v === "string" ? v : "");
  const optional = (v: unknown) => (typeof v === "string" ? v : undefined);
  return {
    username: required(b.username),
    password: required(b.password),
    email: optional(b.email),
    emailCode: optional(b.emailCode),
    inviteCode: optional(b.inviteCode),
  };
}

import { Injectable } from "@nestjs/common";
import * as bcrypt from "bcryptjs";
import { randomUUID } from "crypto";
import { ErrorCode, Keys, PASSWORD_POLICY_HINT, passwordMeetsPolicy } from "@starlive/shared";
import { BizException } from "../common/errors";
import { exec, q, q1 } from "../common/mysql";
import { redis } from "../common/redis";
import { signJwt } from "../common/jwt";
import { invalidateAdminContext, resolveAdmin } from "../common/admin";
import { listEffectiveRolesForUsers } from "../common/role-store";
import { getUserPermKeys } from "../common/user-perms";
import { emailFormatOk, genCode, hashCode, mailerReady, sendVerifyCode } from "../common/mailer";
import { getInviteCode, INVITE_CODE_RE, normalizeInviteCode } from "../common/invite-store";
import { isPasswordPolicyEnabled } from "../common/password-policy";
import type { RegisterInput } from "./register-input";
import {
  createUser,
  getUserByEmail,
  getUserById,
  getUserByUsername,
  recordPasswordStrength,
  setUserField,
  toProfile,
  type UserRecord,
} from "../common/user-store";
import { config } from "../config/config";

@Injectable()
export class AuthService {
  /**
   * 服务账号（部署脚本创建的同步机器人）：它必须是超管才能代运营导入内容，但不代表
   * 「运维已经建好自己的管理员」。判断首装向导时要排除，否则全新部署一启动库里就有超管，
   * 「创建管理员」向导永远不会出现。ID 与 apps/server/scripts/ensure-sync-bot.mjs 的 BOT_ID 一致。
   */
  private static readonly SERVICE_ACCOUNT_IDS = ["u_sync_bot_1"];

  /** 首次部署检测：是否还没有「真人」超级管理员 */
  async needsSetup(): Promise<boolean> {
    if (config.adminUserIds.length > 0) return false;
    const r = redis();
    if (await r.get(Keys.systemSetupDone)) return false;
    // 兼容旧部署：MySQL 里已有真人超级管理员则视为已初始化
    const superAdmin = await q1<{ n: number }>(
      "SELECT COUNT(*) AS n FROM users WHERE is_super_admin = 1 OR role_id = 'super_admin'",
    );
    if (Number(superAdmin?.n ?? 0) > 0) {
      const humans = await q<{ id: string }>(
        "SELECT id FROM users WHERE (is_super_admin = 1 OR role_id = 'super_admin') " +
          "AND id NOT IN (?) LIMIT 1",
        [AuthService.SERVICE_ACCOUNT_IDS],
      );
      if (humans.length > 0) {
        await r.set(Keys.systemSetupDone, "1");
        return false;
      }
    }
    return true;
  }

  /** 维护模式开关（Redis system:features，管理后台即时生效） */
  async maintenanceEnabled(): Promise<boolean> {
    const v = await redis().hget(Keys.systemFeatures, "maintenanceEnabled");
    return v === "true" || v === "1";
  }

  /** 首次部署：创建超级管理员账号并登录 */
  async setupAdmin(input: {
    username: string;
    password: string;
    email?: string;
  }): Promise<{ user: ReturnType<typeof toProfile>; token: string }> {
    if (!(await this.needsSetup())) {
      throw new BizException(ErrorCode.FORBIDDEN, "系统已完成初始化", 403);
    }
    const r = redis();
    // NX 锁防止并发重复初始化
    const locked = await r.set(Keys.systemSetupDone, "pending", "EX", 60, "NX");
    if (!locked) {
      throw new BizException(ErrorCode.FORBIDDEN, "系统正在初始化或已完成", 403);
    }
    try {
      // M5：首装创建超管是内部引导流程，不走邮箱验证码（emailVerifyRequired=true 时
      // 注册要求验证码会让 setup 死锁——首装时既无账号也无邮箱验证码渠道）
      const created = await this.registerWith({ ...input }, { skipEmailVerify: true });
      await exec("UPDATE users SET is_super_admin = 1, role_id = 'super_admin' WHERE id = ?", [
        created.id,
      ]);
      // 新角色体系里超管也要有一条 super_admin 角色（角色管理页/权限分配页才能看到）
      await exec(
        "INSERT IGNORE INTO user_roles (user_id, role_id, granted_by, created_at) VALUES (?, 'super_admin', NULL, ?)",
        [created.id, Date.now()],
      );
      // 保持「每次写 adminUserRoles 必失效缓存」的不变量（见 common/admin.ts）
      invalidateAdminContext(created.id);
      await r.set(Keys.systemSetupDone, "1");
      return this.login({ account: created.username, password: input.password });
    } catch (err) {
      await r.del(Keys.systemSetupDone).catch(() => undefined);
      throw err;
    }
  }

  /** 发送注册验证码到邮箱（60s 限发；devBypass 时验证码随响应返回，仅限开发） */
  async sendEmailCode(email: string): Promise<{
    ok: true;
    expireMinutes: number;
    devCode?: string;
  }> {
    const em = (email ?? "").trim().toLowerCase();
    if (!em) throw new BizException(ErrorCode.INVALID_AMOUNT, "请输入邮箱");
    if (!emailFormatOk(em)) throw new BizException(ErrorCode.INVALID_AMOUNT, "邮箱格式不正确");
    // 部署方关了邮箱验证：验证码用不上，直接说清楚（旧版 App / 旧网页的注册界面还会显示「发送验证码」按钮）
    if (!config.emailVerifyRequired) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        "本站未开启邮箱验证，注册不需要验证码（旧版 App 里验证码一栏随便填 6 位数字即可）",
      );
    }
    // 该邮箱已是注册账号：直接提示占用，不暴露「是否发过码」
    if (await getUserByEmail(em)) {
      throw new BizException(ErrorCode.CONFLICT, "该邮箱已注册，请直接登录", 409);
    }
    // 同邮箱 60s 限发：用 verify_codes.created_at 判断（覆盖写会刷新时间戳）
    const last = await q1<{ created_at: number | string }>(
      "SELECT created_at FROM verify_codes WHERE email = ? LIMIT 1",
      [em],
    );
    if (last) {
      const elapsed = Date.now() - Number(last.created_at);
      if (elapsed < 60_000) {
        throw new BizException(ErrorCode.RATE_LIMITED, `发送太频繁，请 ${60 - Math.floor(elapsed / 1000)} 秒后再试`, 429);
      }
    }
    const code = genCode();
    const expiresAt = Date.now() + config.emailVerifyExpireMinutes * 60_000;
    // 邮件服务不可用（未配置 SMTP 且未开开发旁路）时提前报错，不写验证行
    if (!mailerReady()) {
      throw new BizException(ErrorCode.INTERNAL, "邮件服务暂不可用，请联系客服");
    }
    await exec(
      `INSERT INTO verify_codes (email, code_hash, expires_at, attempts, created_at)
       VALUES (?, ?, ?, 0, ?)
       ON DUPLICATE KEY UPDATE code_hash = VALUES(code_hash), expires_at = VALUES(expires_at), attempts = 0, created_at = VALUES(created_at)`,
      [em, hashCode(em, code), expiresAt, Date.now()],
    );
    try {
      await sendVerifyCode(em, code);
    } catch (err) {
      // 发送失败回滚验证行，避免残留脏数据阻塞 60s 限发窗口
      await exec("DELETE FROM verify_codes WHERE email = ?", [em]).catch(() => undefined);
      if (err instanceof BizException) throw err;
      throw new BizException(ErrorCode.INTERNAL, "验证码邮件发送失败，请稍后重试");
    }
    return {
      ok: true,
      expireMinutes: config.emailVerifyExpireMinutes,
      ...(config.emailVerifyDevBypass ? { devCode: code } : {}),
    };
  }

  /**
   * 对外注册（POST /api/auth/register）。入参只能是请求体里的注册字段——控制器用
   * pickRegisterInput 取，这里没有「跳过邮箱验证码」之类的内部开关。
   */
  async register(input: RegisterInput): Promise<{ id: string; username: string }> {
    return this.registerWith(input, { skipEmailVerify: false });
  }

  /** 注册流程本体。skipEmailVerify 只有首装向导（setupAdmin）在服务端内部传 true */
  private async registerWith(
    input: RegisterInput,
    opts: { skipEmailVerify: boolean },
  ): Promise<{ id: string; username: string }> {
    // 维护门禁：维护期间暂停注册（防绕过登录门禁新建账号）
    const maintenance = await redis().hget(Keys.systemFeatures, "maintenanceEnabled");
    if (maintenance === "true" || maintenance === "1") {
      throw new BizException(ErrorCode.FORBIDDEN, "系统维护中，暂停注册", 403);
    }
    // 系统开关：管理后台可关闭开放注册（默认开启）
    const regFlag = await redis().hget(Keys.systemFeatures, "registrationEnabled");
    if (regFlag === "false" || regFlag === "0") {
      throw new BizException(ErrorCode.FORBIDDEN, "注册已关闭，请联系管理员", 403);
    }
    const username = (input.username ?? "").trim();
    const email = (input.email ?? "").trim().toLowerCase() || undefined;
    // 部署方关了邮箱验证（.env 的 EMAIL_VERIFY_REQUIRED=false）时：邮箱选填、不校验验证码，注册只要用户名和密码
    const emailRequired = config.emailVerifyRequired;
    // 这次注册要不要校验邮箱验证码（首装引导 skipEmailVerify=true 时不校验——setupAdmin 内部创建超管不走验证码）
    const verifyCode = emailRequired && !opts.skipEmailVerify;

    if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{2,20}$/.test(username)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "用户名需 2-20 位字符");
    }
    const passwordPolicyOn = await isPasswordPolicyEnabled();
    if (!input.password || (passwordPolicyOn ? !passwordMeetsPolicy(input.password) : input.password.length < 6)) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        passwordPolicyOn ? `密码需满足：${PASSWORD_POLICY_HINT}` : "密码至少 6 位",
      );
    }
    if (await getUserByUsername(username)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "用户名已被占用");
    }
    if (!email) {
      if (emailRequired) throw new BizException(ErrorCode.INVALID_AMOUNT, "请输入邮箱");
    } else {
      // 填了邮箱就照样查格式和占用（以后可以在「个人资料」里补填，邮箱能用来登录）
      if (!emailFormatOk(email)) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "邮箱格式不正确");
      }
      if (await getUserByEmail(email)) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "邮箱已被占用");
      }
    }
    // 邀请码（选填）：填了就必须是后台生成的、没停用的码。功能开关关着时界面不出这一栏，这里也不记。
    // 不存在 / 已停用 / 格式不对都报同一句话，不区分是哪一种。
    let inviteCode: string | undefined;
    const rawInvite = typeof input.inviteCode === "string" ? input.inviteCode.trim() : "";
    if (rawInvite) {
      const flag = await redis().hget(Keys.systemFeatures, "inviteCodeEnabled");
      const code = normalizeInviteCode(rawInvite);
      const invite =
        flag !== "false" && flag !== "0" && INVITE_CODE_RE.test(code) ? await getInviteCode(code) : null;
      if (!invite || invite.disabled) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "邀请码无效");
      }
      inviteCode = invite.code;
    }
    // 邮箱验证码校验（防烂注册）：必须先获取验证码，且码正确、未过期、错误次数未超限
    if (verifyCode) {
      if (!email) throw new BizException(ErrorCode.INVALID_AMOUNT, "请输入邮箱"); // 上面已保证有值，只为收窄类型
      const code = (input.emailCode ?? "").trim();
      if (!code) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "请先获取邮箱验证码");
      }
      const row = await q1<{
        code_hash: string;
        expires_at: number | string;
        attempts: number | string;
      }>("SELECT code_hash, expires_at, attempts FROM verify_codes WHERE email = ? LIMIT 1", [
        email,
      ]);
      if (!row) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "请先获取邮箱验证码");
      }
      if (Number(row.attempts) >= 5) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "验证码错误次数过多，请重新获取");
      }
      if (Date.now() > Number(row.expires_at)) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "验证码已过期，请重新获取");
      }
      if (hashCode(email, code) !== row.code_hash) {
        await exec("UPDATE verify_codes SET attempts = attempts + 1 WHERE email = ?", [email]);
        throw new BizException(ErrorCode.INVALID_AMOUNT, "验证码错误");
      }
    }

    const passwordHash = await bcrypt.hash(input.password, 10);
    const user = await createUser({ username, email, passwordHash, ...(inviteCode ? { inviteCode } : {}) });
    // 密码策略关闭时也记录强度，后台「用户管理」可以先排查，之后打开策略即可生效
    await recordPasswordStrength(user.id, passwordMeetsPolicy(input.password));
    // 注册成功即消费验证码：该邮箱不能再用同一条验证码二次注册
    if (email) await exec("DELETE FROM verify_codes WHERE email = ?", [email]);
    return { id: user.id, username: user.username };
  }

  async login(input: {
    account: string;
    password: string;
  }): Promise<{ user: ReturnType<typeof toProfile>; token: string }> {
    const account = (input.account ?? "").trim();
    let user =
      (await getUserByUsername(account)) ??
      (await getUserByEmail(account));
    if (!user || !user.passwordHash) {
      throw new BizException(ErrorCode.UNAUTHORIZED, "账号或密码错误", 401);
    }
    const ok = await bcrypt.compare(input.password, user.passwordHash);
    if (!ok) {
      throw new BizException(ErrorCode.UNAUTHORIZED, "账号或密码错误", 401);
    }
    if (user.banned === "true" || user.banned === "1") {
      throw new BizException(ErrorCode.BANNED, "账号已被封禁", 403);
    }
    if (user.disabled === "true" || user.disabled === "1") {
      throw new BizException(ErrorCode.BANNED, "账号已被禁用", 403);
    }
    // 每次密码登录都顺手核验并记录一次强度：旧账号没见过明文，只能等这次登录补上；
    // 这样后台「用户管理」能看到真实的达标 / 不达标状态。
    const passwordStrong = passwordMeetsPolicy(input.password ?? "");
    if (user.passwordStrengthOk !== passwordStrong || !user.passwordCheckedAt) {
      await recordPasswordStrength(user.id, passwordStrong);
    }
    if (!passwordStrong && (await isPasswordPolicyEnabled())) {
      throw new BizException(
        ErrorCode.PASSWORD_CHANGE_REQUIRED,
        "密码强度不达标，请先修改密码后再登录（如当前 App 不支持，请用网页版修改）",
        200,
      );
    }
    const admin = await resolveAdmin(user.id);
    const token = await signJwt({
      sub: user.id,
      name: user.name ?? user.username,
      username: user.username,
      isSuperAdmin: admin.isSuperAdmin,
      permissions: admin.permissions,
      tv: user.tokenVersion,
    });
    return { user: toProfile(user), token };
  }

  async me(userId: string) {
    const user = await getUserById(userId);
    if (!user) return null;
    const [admin, userPermKeys, roleMap] = await Promise.all([
      resolveAdmin(userId),
      getUserPermKeys(userId),
      listEffectiveRolesForUsers([userId]),
    ]);
    // RBAC 角色权限与用户级权限（broadcast/external_source）合并下发，前端据此控制入口显隐
    const merged = Array.from(new Set([...admin.permissions, ...userPermKeys]));
    const roles = roleMap.get(userId) ?? [];
    const { getActiveBadge } = await import("../common/level-store");
    const levelBadge = await getActiveBadge(userId).catch(() => "");
    return {
      ...toProfile(user),
      isSuperAdmin: admin.isSuperAdmin,
      // 兼容旧字段：主角色 id（超级管理员优先，其次按角色列表顺序）；新客户端用 roles
      roleId: roles.find((r) => r.id === "super_admin")?.id ?? roles[0]?.id,
      roles,
      permissions: merged,
      levelBadge,
    };
  }

  /** 用户更新自己的资料 */
  async updateProfile(
    userId: string,
    input: { name?: string; email?: string; avatarUrl?: string },
  ) {
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.UNAUTHORIZED, "未登录", 401);
    const r = redis();
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name || name.length > 20) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "昵称需 1-20 位字符");
      }
      await setUserField(userId, "name", name);
    }
    if (input.email !== undefined) {
      const email = input.email.trim();
      if (email !== (user.email ?? "")) {
        if (email) {
          const existing = await r.get(Keys.userByEmail(email));
          if (existing && existing !== userId) {
            throw new BizException(ErrorCode.INVALID_AMOUNT, "邮箱已被占用");
          }
          await r.set(Keys.userByEmail(email), userId);
        }
        if (user.email) await r.del(Keys.userByEmail(user.email));
        await setUserField(userId, "email", email);
      }
    }
    if (input.avatarUrl !== undefined) {
      await setUserField(userId, "avatarUrl", input.avatarUrl.trim());
    }
    return this.me(userId);
  }

  /**
   * 用户修改自己的密码（OAuth 无密码账号可直接设置）。
   * 改密会让该账号的全部登录态失效（其他设备立即下线），并给当前设备换发新 token。
   */
  async changePassword(userId: string, oldPassword: string, newPassword: string) {
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.UNAUTHORIZED, "未登录", 401);
    const policyOn = await isPasswordPolicyEnabled();
    if (!newPassword || (policyOn ? !passwordMeetsPolicy(newPassword) : newPassword.length < 6)) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        policyOn ? `新密码需满足：${PASSWORD_POLICY_HINT}` : "新密码至少 6 位",
      );
    }
    if (user.passwordHash) {
      const ok = await bcrypt.compare(oldPassword ?? "", user.passwordHash);
      if (!ok) throw new BizException(ErrorCode.UNAUTHORIZED, "当前密码错误", 401);
    }
    const token = await this.issuePasswordChangeToken(user, newPassword);
    return { ok: true, token };
  }

  /**
   * 强制改密：登录被 PASSWORD_CHANGE_REQUIRED 拦下后，用账号 + 旧密码 + 新密码完成改密并直接登录。
   * 只在密码策略开启、当前密码确实不达标时允许；避免变成一个绕过正常登录限制的改密入口。
   */
  async forceChangePassword(input: {
    account: string;
    oldPassword: string;
    newPassword: string;
  }): Promise<{ user: ReturnType<typeof toProfile>; token: string }> {
    const account = (input.account ?? "").trim();
    const user = (await getUserByUsername(account)) ?? (await getUserByEmail(account));
    if (!user || !user.passwordHash) {
      throw new BizException(ErrorCode.UNAUTHORIZED, "账号或密码错误", 401);
    }
    const ok = await bcrypt.compare(input.oldPassword ?? "", user.passwordHash);
    if (!ok) throw new BizException(ErrorCode.UNAUTHORIZED, "账号或密码错误", 401);
    if (user.banned === "true" || user.banned === "1") {
      throw new BizException(ErrorCode.BANNED, "账号已被封禁", 403);
    }
    if (user.disabled === "true" || user.disabled === "1") {
      throw new BizException(ErrorCode.BANNED, "账号已被禁用", 403);
    }
    if (!(await isPasswordPolicyEnabled())) {
      throw new BizException(ErrorCode.FORBIDDEN, "密码强度策略未开启，请直接登录", 403);
    }
    if (passwordMeetsPolicy(input.oldPassword ?? "")) {
      throw new BizException(ErrorCode.CONFLICT, "当前密码已符合要求，请直接登录", 409);
    }
    if (!passwordMeetsPolicy(input.newPassword ?? "")) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `新密码需满足：${PASSWORD_POLICY_HINT}`);
    }
    if (await this.maintenanceEnabled()) {
      const admin = await resolveAdmin(user.id);
      if (!admin.isSuperAdmin) {
        throw new BizException(ErrorCode.FORBIDDEN, "系统维护中，暂停登录", 403);
      }
    }
    const token = await this.issuePasswordChangeToken(user, input.newPassword);
    return { user: toProfile(user), token };
  }

  /** 写入新密码、记录强度并签发新会话（旧 token 全部失效，当前设备换发新 token） */
  private async issuePasswordChangeToken(user: UserRecord, newPassword: string): Promise<string> {
    const hash = await bcrypt.hash(newPassword, 10);
    // setUserField 写 passwordHash 时会顺带吊销旧登录态（令牌版本 +1）
    await setUserField(user.id, "passwordHash", hash);
    await recordPasswordStrength(user.id, passwordMeetsPolicy(newPassword));
    const admin = await resolveAdmin(user.id);
    return signJwt({
      sub: user.id,
      name: user.name ?? user.username,
      username: user.username,
      isSuperAdmin: admin.isSuperAdmin,
      permissions: admin.permissions,
      tv: user.tokenVersion + 1,
    });
  }

  async guest(): Promise<{ guestId: string }> {
    return { guestId: `g_${randomUUID()}` };
  }

  /** OAuth 是否已配置（前端据此决定是否展示入口；后台面板配置优先） */
  async oauthStatus(): Promise<{ enabled: boolean; name: string }> {
    const { getOAuthConfig } = await import("../common/runtime-config");
    const oauth = await getOAuthConfig();
    return {
      enabled: Boolean(oauth.clientId && oauth.authUrl),
      name: oauth.providerName,
    };
  }

  /**
   * M2：OAuth redirect 白名单校验——只允许站内相对路径（/ 开头且非 // 开头），
   * 防 https://evil.com / /\evil.com / //evil.com 等开放重定向钓鱼。
   * 不合法一律回落 "/"。
   */
  private safeRedirectPath(redirect: string): string {
    const raw = (redirect ?? "").trim();
    if (!raw) return "/";
    if (!raw.startsWith("/")) return "/";
    if (raw.startsWith("//")) return "/";
    if (raw.startsWith("/\\")) return "/";
    // 控制字符/空白注入（如 /\t/evil.com、/\r）拒绝
    if (/[\s\u0000-\u001f]/.test(raw)) return "/";
    // 反斜杠 trick（浏览器把 \ 当 / 处理：/\evil.com 是协议相对 URL）→ 替换后须仍以单 / 开头
    if (raw.replace(/\\/g, "/").startsWith("//")) return "/";
    return raw;
  }

  async oauthAuthorizeUrl(redirect: string): Promise<string> {
    const { getOAuthConfig } = await import("../common/runtime-config");
    const oauth = await getOAuthConfig();
    if (!oauth.clientId || !oauth.authUrl) {
      throw new BizException(ErrorCode.INTERNAL, "第三方登录暂不可用");
    }
    const params = new URLSearchParams({
      client_id: oauth.clientId,
      redirect_uri: oauth.redirectUri,
      response_type: "code",
      scope: "read",
      state: encodeURIComponent(this.safeRedirectPath(redirect)),
    });
    return `${oauth.authUrl}?${params.toString()}`;
  }

  /** OAuth 回跳地址（oauth-callback 用，同一套白名单校验） */
  safeOAuthRedirect(state: string): string {
    const raw = state ? decodeURIComponent(state) : "/";
    return this.safeRedirectPath(raw);
  }

  /** 用授权码换取 OAuth 身份（token 交换 + 用户信息） */
  private async fetchOAuthIdentity(code: string): Promise<{
    oauthId: string;
    info: { id?: number | string; username?: string; name?: string; avatar_url?: string; email?: string };
  }> {
    const { getOAuthConfig } = await import("../common/runtime-config");
    const oauth = await getOAuthConfig();
    // OAuth2 标准要求 token 端点用 form-urlencoded（linux.do 等不解析 JSON body）
    const tokenRes = await fetch(oauth.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: oauth.clientId,
        client_secret: oauth.clientSecret,
        code,
        redirect_uri: oauth.redirectUri,
        grant_type: "authorization_code",
      }).toString(),
    });
    const tokenData = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!tokenData.access_token) {
      const detail = tokenData.error_description || tokenData.error || `HTTP ${tokenRes.status}`;
      throw new BizException(ErrorCode.UNAUTHORIZED, `OAuth 授权失败：${detail}`, 401);
    }
    const infoRes = await fetch(oauth.userInfoUrl, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const info = (await infoRes.json()) as {
      id?: number | string;
      username?: string;
      name?: string;
      avatar_url?: string;
      email?: string;
    };
    const oauthId = String(info.id ?? info.username ?? "");
    if (!oauthId) {
      throw new BizException(ErrorCode.UNAUTHORIZED, "OAuth 用户信息缺失", 401);
    }
    return { oauthId, info };
  }

  async oauthLogin(code: string): Promise<{ user: ReturnType<typeof toProfile>; token: string }> {
    const { oauthId, info } = await this.fetchOAuthIdentity(code);

    // 1) 绑定索引优先：已绑定的注册账号直接登录
    const boundId = await redis().get(Keys.oauthUid(oauthId));
    let user = boundId ? await getUserById(boundId) : null;

    // 2) 兼容历史 oauth_ 独立账号，并回填索引
    if (!user) {
      const username = `oauth_${oauthId}`;
      user = await getUserByUsername(username);
      if (user) await redis().set(Keys.oauthUid(oauthId), user.id);
    }

    // 3) 都没有则创建新账号（受「开放注册」开关约束，已有账号不受影响）
    if (!user) {
      const regFlag = await redis().hget(Keys.systemFeatures, "registrationEnabled");
      if (regFlag === "false" || regFlag === "0") {
        throw new BizException(ErrorCode.FORBIDDEN, "注册已关闭，请联系管理员", 403);
      }
      const username = `oauth_${oauthId}`;
      user = await createUser({
        username,
        name: info.name ?? info.username ?? username,
        email: info.email,
        passwordHash: "",
      });
      await redis().set(Keys.oauthUid(oauthId), user.id);
      await setUserField(user.id, "oauthId", oauthId);
      await setUserField(user.id, "oauthName", info.username ?? info.name ?? "");
      if (info.avatar_url) {
        await setUserField(user.id, "avatarUrl", info.avatar_url);
      }
    }
    // 带有本地密码的账号：第三方登录拿不到明文，无法核验旧密码强度。
    // 策略开启且尚未确认达标时，要求先用账号密码登录核验/改密，避免绕过强制改密。
    if (user.passwordHash && (await isPasswordPolicyEnabled()) && user.passwordStrengthOk !== true) {
      throw new BizException(
        ErrorCode.FORBIDDEN,
        "请先使用账号密码登录并完成密码强度校验，再使用第三方登录",
        403,
      );
    }
    const admin = await resolveAdmin(user.id);
    const token = await signJwt({
      sub: user.id,
      name: user.name ?? user.username,
      username: user.username,
      isSuperAdmin: admin.isSuperAdmin,
      permissions: admin.permissions,
      tv: user.tokenVersion,
    });
    return { user: toProfile(user), token };
  }

  /** 发起绑定：生成一次性 nonce（防 CSRF 绑定劫持），跳转授权页 */
  async oauthBindUrl(userId: string): Promise<string> {
    const { getOAuthConfig } = await import("../common/runtime-config");
    const oauth = await getOAuthConfig();
    if (!oauth.clientId || !oauth.authUrl) {
      throw new BizException(ErrorCode.INTERNAL, "第三方登录暂不可用");
    }
    const nonce = randomUUID().replace(/-/g, "");
    await redis().set(Keys.oauthBindNonce(nonce), userId, "EX", 600);
    const params = new URLSearchParams({
      client_id: oauth.clientId,
      redirect_uri: oauth.redirectUri,
      response_type: "code",
      scope: "read",
      state: `bind:${nonce}`,
    });
    return `${oauth.authUrl}?${params.toString()}`;
  }

  /** 完成绑定：nonce 换回发起用户，将 OAuth 身份挂到该账号 */
  async oauthBind(code: string, nonce: string): Promise<void> {
    const key = Keys.oauthBindNonce(nonce);
    const userId = await redis().get(key);
    if (!userId) {
      throw new BizException(ErrorCode.UNAUTHORIZED, "绑定会话已过期，请重新发起", 401);
    }
    await redis().del(key);

    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);

    const { oauthId, info } = await this.fetchOAuthIdentity(code);

    const existing = await redis().get(Keys.oauthUid(oauthId));
    if (existing && existing !== userId) {
      throw new BizException(ErrorCode.FORBIDDEN, "该 OAuth 账号已绑定其他用户", 403);
    }
    // 该 OAuth 身份已有历史独立账号（oauth_xxx）时禁止绑定，避免一个身份两个账号
    const legacy = await getUserByUsername(`oauth_${oauthId}`);
    if (legacy && legacy.id !== userId) {
      throw new BizException(ErrorCode.FORBIDDEN, "该 OAuth 账号已有独立账号，请直接用它登录", 403);
    }

    // 换绑：清掉本账号旧的 OAuth 索引
    const prevOauthId = (user as { oauthId?: string }).oauthId;
    if (prevOauthId && prevOauthId !== oauthId) {
      await redis().del(Keys.oauthUid(prevOauthId));
    }
    await redis().set(Keys.oauthUid(oauthId), userId);
    await setUserField(userId, "oauthId", oauthId);
    await setUserField(userId, "oauthName", info.username ?? info.name ?? "");
  }

  async oauthBindStatus(userId: string): Promise<{ bound: boolean; boundName: string }> {
    const user = await getUserById(userId);
    const raw = user as { oauthId?: string; oauthName?: string } | null;
    return {
      bound: Boolean(raw?.oauthId),
      boundName: raw?.oauthName ?? "",
    };
  }

  async oauthUnbind(userId: string): Promise<{ ok: boolean }> {
    const user = await getUserById(userId);
    const raw = user as ({ oauthId?: string } & typeof user) | null;
    if (!raw?.oauthId) {
      throw new BizException(ErrorCode.NOT_FOUND, "当前未绑定 OAuth 账号", 404);
    }
    // 没有密码的账号解绑后将无法登录，先设置密码
    if (!user?.passwordHash) {
      throw new BizException(ErrorCode.FORBIDDEN, "请先在下方设置登录密码，再解绑", 403);
    }
    await redis().del(Keys.oauthUid(raw.oauthId));
    await redis().hdel(Keys.user(userId), "oauthId", "oauthName");
    return { ok: true };
  }
}

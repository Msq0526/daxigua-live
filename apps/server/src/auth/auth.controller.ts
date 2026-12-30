import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { config } from "../config/config";
import { ensureGuestId } from "../common/guest-identity";
import { resolveAdmin } from "../common/admin";
import { BizException } from "../common/errors";
import { ErrorCode } from "@starlive/shared";
import { AuthGuard, OptionalAuthGuard, type AuthedRequest } from "../common/guards";
import { assertRateLimit, clientIp } from "../common/rate-limit";
import { AuthService } from "./auth.service";
import { pickRegisterInput } from "./register-input";

function setSessionCookie(res: Response, token: string): void {
  res.cookie(config.sessionCookie, token, {
    httpOnly: true,
    maxAge: config.sessionTtl * 1000,
    sameSite: config.cookieSameSite,
    secure: config.cookieSecure || config.appBaseUrl.startsWith("https"),
    path: "/",
  });
}

@Controller("auth")
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Get("setup-status")
  async setupStatus() {
    return { needsSetup: await this.auth.needsSetup() };
  }

  @Post("setup")
  async setup(
    @Body() body: { username: string; password: string; email?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const { user, token } = await this.auth.setupAdmin(body);
    setSessionCookie(res, token);
    // token 同时下发到响应体：App/RN 等非浏览器客户端存起来走 Authorization: Bearer
    return { user, token };
  }

  @Post("send-code")
  async sendCode(
    @Req() req: Request,
    @Body() body: { email?: string },
  ) {
    // 同 IP 限流（防烂注册）：1 小时最多 3 次；同邮箱 60s 限发在 service 内判断
    await assertRateLimit(`sendcode:${clientIp(req)}`, 3, 3600, "发送验证码太频繁，请1小时后再试");
    return this.auth.sendEmailCode(body?.email ?? "");
  }

  @Post("register")
  async register(
    @Req() req: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    await assertRateLimit(`register:${clientIp(req)}`, 5, 300, "注册太频繁，请稍后再试");
    // 请求体只取注册用的字段，不能原样透传给服务层（见 pickRegisterInput）
    const input = pickRegisterInput(body);
    const created = await this.auth.register(input);
    const { token } = await this.auth.login({
      account: created.username,
      password: input.password,
    });
    setSessionCookie(res, token);
    return { user: created, token };
  }

  @Post("login")
  async login(
    @Req() req: Request,
    @Body() body: { account: string; password: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    await assertRateLimit(`login:${clientIp(req)}`, 10, 60, "登录尝试太频繁，请稍后再试");
    const { user, token } = await this.auth.login(body);
    // 维护门禁：维护期间仅超管可登录（isSuperAdmin 来自 resolveAdmin 的 DB 角色判定）
    const adminCtx = await resolveAdmin(user.id);
    if (await this.auth.maintenanceEnabled()) {
      if (!adminCtx.isSuperAdmin) {
        throw new BizException(ErrorCode.FORBIDDEN, "系统维护中，暂停登录", 403);
      }
    }
    setSessionCookie(res, token);
    return { user, token };
  }

  @Post("logout")
  logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(config.sessionCookie, { path: "/" });
    return { ok: true };
  }

  @Get("me")
  @UseGuards(OptionalAuthGuard)
  async me(@Req() req: AuthedRequest) {
    if (!req.user?.sub) return { user: null };
    return { user: await this.auth.me(req.user.sub) };
  }

  @Post("profile-update")
  @UseGuards(AuthGuard)
  async profileUpdate(
    @Req() req: AuthedRequest,
    @Body() body: { name?: string; email?: string; avatarUrl?: string },
  ) {
    return { user: await this.auth.updateProfile(req.user!.sub, body) };
  }

  @Post("password-change")
  @UseGuards(AuthGuard)
  async passwordChange(
    @Req() req: AuthedRequest,
    @Body() body: { oldPassword?: string; newPassword: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.auth.changePassword(req.user!.sub, body.oldPassword ?? "", body.newPassword);
    // 改密会让旧登录态全部失效：浏览器（Cookie 会话）在这里直接换发新 cookie，当前设备不掉线；
    // App 端用响应体里的新 token 覆盖本地保存的旧 token。
    setSessionCookie(res, r.token);
    return { ok: true, token: r.token };
  }

  /**
   * 密码强度不达标时的强制改密入口：用账号 + 旧密码 + 新密码完成改密并直接登录。
   * 与登录共用同一 IP 限流桶，避免被拿来暴力枚举密码。
   */
  @Post("password-force-change")
  async passwordForceChange(
    @Req() req: Request,
    @Body() body: { account?: string; oldPassword?: string; newPassword?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    await assertRateLimit(`login:${clientIp(req)}`, 10, 60, "登录尝试太频繁，请稍后再试");
    const r = await this.auth.forceChangePassword({
      account: body.account ?? "",
      oldPassword: body.oldPassword ?? "",
      newPassword: body.newPassword ?? "",
    });
    setSessionCookie(res, r.token);
    return { user: r.user, token: r.token };
  }

  /** 游客身份：签名 ID 写入 HttpOnly Cookie（已有有效身份则沿用；新签按 IP 限频——游客换身份只能走这里） */
  @Post("guest")
  async guest(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return { guestId: await ensureGuestId(req, res) };
  }

  @Get("oauth-status")
  oauthStatus() {
    return this.auth.oauthStatus();
  }

  @Get("oauth-initiate")
  async oauthInitiate(
    @Query("redirect") redirect: string,
    @Res() res: Response,
  ) {
    const url = await this.auth.oauthAuthorizeUrl(redirect);
    res.redirect(url);
  }

  /** 发起绑定：登录用户将 OAuth 身份绑到当前账号 */
  @Get("oauth-bind-initiate")
  @UseGuards(AuthGuard)
  async oauthBindInitiate(@Req() req: AuthedRequest, @Res() res: Response) {
    const url = await this.auth.oauthBindUrl(req.user!.sub);
    res.redirect(url);
  }

  @Get("oauth-bind-status")
  @UseGuards(AuthGuard)
  oauthBindStatus(@Req() req: AuthedRequest) {
    return this.auth.oauthBindStatus(req.user!.sub);
  }

  @Post("oauth-unbind")
  @UseGuards(AuthGuard)
  oauthUnbind(@Req() req: AuthedRequest) {
    return this.auth.oauthUnbind(req.user!.sub);
  }

  @Get("oauth-callback")
  async oauthCallback(
    @Query("code") code: string,
    @Query("state") state: string,
    @Res() res: Response,
    @Query("error") error?: string,
    @Query("error_description") errorDescription?: string,
  ) {
    const isBind = Boolean(state?.startsWith("bind:"));
    const errPage = (msg: string) =>
      res.redirect(
        isBind
          ? `/profile?oauth_bind_error=${encodeURIComponent(msg)}`
          : `/login?oauth_error=${encodeURIComponent(msg)}`,
      );

    // 授权阶段被 Provider 拒绝（如 unauthorized_client）：透传真实错误便于排查
    if (error) {
      errPage(`OAuth 授权被拒绝：${errorDescription || error}`);
      return;
    }

    // 绑定回调：state 携带一次性 nonce，找回发起用户
    if (isBind) {
      try {
        await this.auth.oauthBind(code, state.slice("bind:".length));
        res.redirect("/profile?oauth_bind=ok");
      } catch (e) {
        errPage(e instanceof Error ? e.message : "绑定失败");
      }
      return;
    }

    try {
      const { token } = await this.auth.oauthLogin(code);
      setSessionCookie(res, token);
      // M2：回跳走白名单校验（state 可被控制时防开放重定向）
      const redirect = this.auth.safeOAuthRedirect(state ?? "");
      res.redirect(redirect);
    } catch (e) {
      // 失败回登录页展示错误，而不是落在 JSON 报错页
      const msg = e instanceof Error ? e.message : "OAuth 登录失败";
      res.redirect(`/login?oauth_error=${encodeURIComponent(msg)}`);
    }
  }
}

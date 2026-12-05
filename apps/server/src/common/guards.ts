import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  SetMetadata,
} from "@nestjs/common";
import type { Request } from "express";
import { Reflector } from "@nestjs/core";
import { config } from "../config/config";
import { verifyJwt, type JwtPayload } from "./jwt";
import { matchPermission } from "./permissions";

export interface AuthedRequest extends Request {
  user?: JwtPayload;
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

/** 从请求中解析会话 token：Authorization: Bearer 优先（App/第三方），其次 httpOnly cookie（Web） */
function extractSessionToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const cookies = parseCookies(req);
  return cookies[config.sessionCookie];
}

function extractViewerToken(req: Request): string | undefined {
  const cookies = parseCookies(req);
  return cookies[config.viewerCookie];
}

/** 校验登录态，将用户信息挂载到 req.user */
@Injectable()
export class AuthGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const token = extractSessionToken(req);
    if (!token) throw new UnauthorizedException("not_authenticated");
    const payload = await verifySessionToken(token);
    if (!payload) throw new UnauthorizedException("invalid_token");
    req.user = payload;
    return true;
  }
}

/** 可选登录态（游客也可访问）；token 存在但已失效（过期 / 被吊销）时按游客处理 */
@Injectable()
export class OptionalAuthGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const token = extractSessionToken(req);
    if (token) {
      const payload = await verifySessionToken(token);
      if (payload) req.user = payload;
    }
    return true;
  }
}

/**
 * 会话 token 是否仍然有效：签名与有效期之外，还要看「是否已被吊销」——
 * 账号被封禁 / 禁用、密码被重置或修改时 users.token_version 会 +1，
 * token 里记录的签发版本（tv）对不上即失效；账号已不存在同样拒绝。
 * 版本号快照有 3s 进程内缓存，吊销时会主动清掉，所以是即时生效的。
 * 数据库异常按「未登录」处理（fail-closed）。
 * 带 scope 的令牌是专用凭据（TVBox 订阅、视频播放地址里的），放在 URL 里流转、可能被看到，
 * 一律不能当登录态用——登录令牌本身不带 scope。
 */
export async function verifySessionToken(token: string): Promise<JwtPayload | null> {
  const payload = await verifyJwt(token);
  if (!payload?.sub || payload.scope) return null;
  const { getSessionGuard } = await import("./user-store");
  const g = await getSessionGuard(payload.sub).catch(() => null);
  if (!g || g.banned || g.disabled) return null;
  if (Number(payload.tv ?? 0) !== g.tokenVersion) return null;
  return payload;
}

/** 任意管理员鉴权（实时解析角色权限） */
@Injectable()
export class RequireAdminGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const token = extractSessionToken(req);
    if (!token) throw new UnauthorizedException("not_authenticated");
    const payload = await verifySessionToken(token);
    if (!payload) throw new UnauthorizedException("invalid_token");

    const { resolveAdmin } = await import("./admin");
    const admin = await resolveAdmin(payload.sub);
    if (!admin.isSuperAdmin && admin.permissions.length === 0) {
      throw new ForbiddenException("no_permission");
    }
    req.user = payload;
    return true;
  }
}

/** 超级管理员鉴权 */
@Injectable()
export class SuperAdminGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const token = extractSessionToken(req);
    if (!token) throw new UnauthorizedException("not_authenticated");
    const payload = await verifySessionToken(token);
    if (!payload) throw new UnauthorizedException("invalid_token");

    const { resolveAdmin } = await import("./admin");
    const admin = await resolveAdmin(payload.sub);
    if (!admin.isSuperAdmin) {
      throw new ForbiddenException("super_admin_required");
    }
    req.user = payload;
    return true;
  }
}

export const ADMIN_PERM_KEY = "admin:perm";

/**
 * 标注一个管理接口所需的权限键。判定走 matchPermission：持 `users.*` 即覆盖 `users.ban`；
 * 超级管理员恒放行。需配合 @UseGuards(AdminPermGuard) 使用，且必须排在登录/管理员守卫之后。
 */
export const AdminPerm = (perm: string): MethodDecorator & ClassDecorator =>
  SetMetadata(ADMIN_PERM_KEY, perm);

/**
 * 按权限键鉴权（实时解析，不信任 JWT 里的权限快照——角色变更后立即生效）。
 * 未标注权限键的管理接口默认只有超管能调（fail-closed：以后新增路由忘了标注也不会对受限管理员敞开）。
 */
@Injectable()
export class AdminPermGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const userId = req.user?.sub;
    if (!userId) throw new UnauthorizedException("not_authenticated");

    const perm = this.reflector.getAllAndOverride<string | undefined>(ADMIN_PERM_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const { resolveAdmin } = await import("./admin");
    const admin = await resolveAdmin(userId);
    if (admin.isSuperAdmin) return true;
    if (!perm || !matchPermission(perm, admin.permissions)) {
      throw new ForbiddenException("no_permission");
    }
    return true;
  }
}

export function getViewerToken(req: Request): string | undefined {
  return extractViewerToken(req);
}

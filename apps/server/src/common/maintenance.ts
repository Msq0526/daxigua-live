import type { Request, Response, NextFunction } from "express";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "./errors";
import { redis } from "./redis";
import { Keys } from "@starlive/shared";

/**
 * 维护模式门禁（H4 修复）：
 * 维护开启时，普通用户（非超管）访问全部需鉴权接口返回 403「系统维护中」；
 * 放行清单：/login /register /send-code /setup* /guest /oauth-* /health /system/*（公开只读）
 * 以及一切无需登录的公开查询。超管（isSuperAdmin）不受限。
 *
 * 实现为全局 Express 中间件（挂在全局 Guard 之前执行不了——Nest middleware 早于 guard，
 * 这里选 middleware：无需改 common/guards.ts，且对 REST 全局生效）。
 * WS JOIN_ROOM 的同一检查在 realtime.gateway.ts 内联实现（放行超管）。
 */

/** 维护期间放行的 REST 路径前缀/精确路径（/api 全局前缀已被剥掉后的 path） */
const MAINTENANCE_ALLOW_PATHS = new Set<string>([
  "auth/login",
  "auth/register",
  "auth/send-code",
  "auth/logout",
  "auth/setup",
  "auth/setup-status",
  "auth/guest",
  "auth/oauth-status",
  "auth/oauth-initiate",
  "auth/oauth-callback",
  "health",
]);

/** 放行前缀：公开只读配置/特性（登录页渲染所需） */
const MAINTENANCE_ALLOW_PREFIXES = ["system/", "auth/oauth-bind"];

/** 维护开启时普通用户统一 403 文案 */
export const MAINTENANCE_MESSAGE = "系统维护中，请稍后再试";

/** 读维护开关（Redis system:features，管理后台即时生效） */
export async function maintenanceEnabledNow(): Promise<boolean> {
  try {
    const v = await redis().hget(Keys.systemFeatures, "maintenanceEnabled");
    return v === "true" || v === "1";
  } catch {
    // Redis 不可用/测试环境未 mock 该字段：按关闭处理（fail-open 与主闸口一致）
    return false;
  }
}

function allowedBy(pathNoPrefix: string): boolean {
  if (MAINTENANCE_ALLOW_PATHS.has(pathNoPrefix)) return true;
  return MAINTENANCE_ALLOW_PREFIXES.some((p) => pathNoPrefix.startsWith(p));
}

/** 从请求解析登录用户（不抛错；仅用于维护门禁的超管判定） */
async function resolveRequestUser(req: Request): Promise<{ sub: string } | null> {
  const auth = req.headers.authorization;
  const cookie = req.headers.cookie ?? "";
  let token: string | undefined;
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) token = m[1]!.trim();
  }
  if (!token) {
    for (const part of cookie.split(";")) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const name = part.slice(0, idx).trim();
      if (name !== "session") continue;
      token = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  if (!token) return null;
  const { verifyJwt } = await import("./jwt");
  const payload = await verifyJwt(token);
  return payload?.sub ? { sub: payload.sub } : null;
}

/**
 * 全局维护中间件：维护开启时——
 * - 放行清单内路径直接过；
 * - 其余请求须为已登录超管，否则 403（未登录也是 403，不泄露登录态差异）。
 */
export function maintenanceGuard(): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      try {
        if (!(await maintenanceEnabledNow())) {
          next();
          return;
        }
        // req.path 在全局前缀 /api 挂载后是剩余路径（如 auth/login）
        const p = req.path.replace(/^\/+/, "").replace(/^api\//, "");
        if (allowedBy(p)) {
          next();
          return;
        }
        const user = await resolveRequestUser(req);
        if (user) {
          const { resolveAdmin } = await import("./admin");
          const admin = await resolveAdmin(user.sub).catch(() => null);
          if (admin?.isSuperAdmin) {
            next();
            return;
          }
        }
        res
          .status(403)
          .json({ code: ErrorCode.FORBIDDEN, message: MAINTENANCE_MESSAGE });
      } catch (e) {
        // 维护检查自身故障不阻塞正常流量（fail-open），但记录日志
        // eslint-disable-next-line no-console
        console.error("[maintenance-guard]", e instanceof Error ? e.message : e);
        next();
      }
    })();
  };
}

/** WS/服务层共用：维护开启且非超管 → 抛 403 业务异常；超管/未开启放行 */
export async function assertNotMaintenanceForUser(userId: string | undefined): Promise<void> {
  if (!(await maintenanceEnabledNow())) return;
  if (userId) {
    const { resolveAdmin } = await import("./admin");
    const admin = await resolveAdmin(userId).catch(() => null);
    if (admin?.isSuperAdmin) return;
  }
  throw new BizException(ErrorCode.FORBIDDEN, MAINTENANCE_MESSAGE, 403);
}

/** 便捷导出：BizException 形态（供单元测试断言） */
export function maintenanceException(): BizException {
  return new BizException(ErrorCode.FORBIDDEN, MAINTENANCE_MESSAGE, 403);
}

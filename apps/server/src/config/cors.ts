import { config, isProduction } from "./config";

/**
 * M1：CORS 来源决策（从 main.ts 抽成纯函数便于单测）。
 * - CORS_ORIGINS 配置了 → 严格白名单（无 origin 头的同源/curl 请求放行）
 * - 未配置 + dev → 反射任意源（宽松 + 启动 warn）
 * - 未配置 + production → 只允许同源（不回写 CORS 头，跨源被浏览器拦截）
 */
export type CorsDecision = "whitelist" | "reflect-any" | "same-origin-only";

export function corsDecision(): CorsDecision {
  if (config.corsOrigins.length > 0) return "whitelist";
  return isProduction ? "same-origin-only" : "reflect-any";
}

/** enableCors 的 origin 回调工厂（白名单模式下用） */
export function whitelistOriginCallback(
  allowed: string[],
): (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => void {
  return (origin, cb) => {
    // 无 Origin 头 = 同源请求 / 服务器间调用 / curl：放行（无 CORS 头可回写）
    if (!origin || allowed.includes(origin)) {
      cb(null, true);
      return;
    }
    cb(null, false);
  };
}

/** 供单测/启动日志使用：返回当前决策与白名单 */
export function describeCorsDecision(): CorsDecision {
  return corsDecision();
}

/** main.ts 组装 enableCors 参数（含 dev 宽松 warn） */
export function buildCorsOptions(): {
  origin: boolean | ((origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => void);
  credentials: boolean;
} {
  const decision = corsDecision();
  if (decision === "whitelist") {
    return { origin: whitelistOriginCallback(config.corsOrigins), credentials: true };
  }
  if (decision === "reflect-any") {
    // eslint-disable-next-line no-console
    console.warn(
      "[config] 未配置 CORS_ORIGINS，开发环境放行任意来源（生产环境将只允许同源）",
    );
    return { origin: true, credentials: true };
  }
  // same-origin-only：origin:false 不回写 CORS 头
  return { origin: false, credentials: true };
}

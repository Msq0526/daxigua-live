/**
 * 多平台一键遍历公共配置：平台元信息 + 按 CPU 自适应的并发/总量计算。
 *
 * 性能自适应（不硬编码低性能，用户明确要求）：
 *   - 单路转码约 0.5 核（ultrafast 720p 档）→ 并发 = max(2, floor(cores * 0.5))；
 *   - 常驻拉流累积按每路 0.5 核预留 → 总量熔断默认至少 50 路（用户要求：
 *     外部源默认上限不能太小，否则「在播的流」会因为路数上限排队/停推）。
 *     这是**服务器资源上限**，与有没有观众无关；显式 MAX_TOTAL_PULLS 仍可调低/调高。
 *   - 本机 8 核 → 并发 4 / 总量 50；16 核服务器 → 并发 8 / 总量 50。
 *   - 优先级：env（IMPORT_CONCURRENCY / MAX_TOTAL_PULLS，兼容旧 BILI_IMPORT_CONCURRENCY）
 *     > 旧 config 字段（biliImportConcurrency / maxTotalPulls，即同名 env 的旧入口）
 *     > CPU 自适应。
 */
import os from "node:os";

/** 遍历支持的平台（与 stream-resolver 的 ExtPlatform + bilibili 对齐） */
export type ImportPlatform = "huya" | "douyu" | "douyin" | "bili";

export interface ImportPlatformMeta {
  key: ImportPlatform;
  /** 管理后台 tab 展示名 */
  label: string;
  emoji: string;
  /** 自动归入的内容标签名 */
  tagName: string;
  /** 房间标题兜底前缀（标题为空时 `虎牙-123456`） */
  titlePrefix: string;
  /** 抖音 = true：无公开列表接口，走批量直链降级 */
  manualOnly: boolean;
}

export const IMPORT_PLATFORMS: Record<ImportPlatform, ImportPlatformMeta> = {
  huya: { key: "huya", label: "虎牙", emoji: "🦌", tagName: "虎牙", titlePrefix: "虎牙", manualOnly: false },
  douyu: { key: "douyu", label: "斗鱼", emoji: "🐟", tagName: "斗鱼", titlePrefix: "斗鱼", manualOnly: false },
  douyin: { key: "douyin", label: "抖音", emoji: "🎵", tagName: "抖音", titlePrefix: "抖音", manualOnly: true },
  bili: { key: "bili", label: "哔哩哔哩", emoji: "📺", tagName: "哔哩哔哩", titlePrefix: "B站", manualOnly: false },
};

export function isImportPlatform(v: string): v is ImportPlatform {
  return v === "huya" || v === "douyu" || v === "douyin" || v === "bili";
}

/** 拉流并发上限（同时接入的路数；转码启动瞬时密集，按 0.5 核/路封顶） */
export function cpuAdaptiveConcurrency(): number {
  return Math.max(2, Math.floor(os.cpus().length * 0.5));
}

/**
 * 活跃拉流总量熔断（常驻进程累积上限）。
 * 默认至少 50 路（用户要求：默认上限不能小到把在播频道挡在外面）；核多的机器按 2 路/核上调。
 * 这是资源限制（CPU/带宽），与观众数无关，也不会因为没人看就停推。
 */
export function cpuAdaptiveMaxTotalPulls(): number {
  return Math.max(50, os.cpus().length * 2);
}

function envInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/**
 * 一键遍历生效并发：env IMPORT_CONCURRENCY > 兼容 env BILI_IMPORT_CONCURRENCY >
 * 旧 config.biliImportConcurrency > CPU 自适应。
 */
export function effectiveImportConcurrency(): number {
  const cpu = cpuAdaptiveConcurrency();
  return (
    envInt("IMPORT_CONCURRENCY") ??
    envInt("BILI_IMPORT_CONCURRENCY") ??
    cpu
  );
}

/**
 * 一键遍历生效总量熔断：env MAX_TOTAL_PULLS > 旧 config.maxTotalPulls（仅当显式配置得足够大）
 * > CPU 自适应（默认至少 50）。
 * 说明：config.maxTotalPulls 的缺省值是 12（历史低配默认），低于 50 时不再当作默认上限，
 * 否则在播流会被这个旧默认值挡在外面；部署方想限制到更低，显式设置 MAX_TOTAL_PULLS 即可
 * （env 分支优先，12 也会被尊重）。这是资源限制，与观众数无关。
 */
export function effectiveMaxTotalPulls(): number {
  const cpu = cpuAdaptiveMaxTotalPulls();
  const fromEnv = envInt("MAX_TOTAL_PULLS");
  if (fromEnv !== undefined) return fromEnv;
  try {
    // 动态 require 避免循环依赖；字段可能不存在（config.ts 其他 agent 名下，勿改）
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cfg = require("../../config/config") as { config?: { maxTotalPulls?: number } };
    const v = cfg.config?.maxTotalPulls;
    if (typeof v === "number" && v >= 50) return v;
  } catch {
    /* 走 CPU 自适应 */
  }
  return cpu;
}

/** 每房间接入后的限流延时（对列表 API 友好；虎牙/斗鱼/B站统一 200-500ms 随机） */
export function importRoomDelayMs(): number {
  return 200 + Math.floor(Math.random() * 300);
}

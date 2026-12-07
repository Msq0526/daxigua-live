import { Worker } from "node:worker_threads";
import { compileSensitiveWord, isRegexEntry } from "@starlive/shared";

/**
 * 后台添加敏感词时的校验：
 *   1. 写法要对（正则要能编译，标志只能是 i / m / s / u）—— compileSensitiveWord；
 *   2. 不能有「量词套量词」的写法 —— compileSensitiveWord 里的静态判断；
 *   3. 正则另外拿到一个独立线程里拿几条「专门卡正则的长串」实际试跑，任何一条超过 50 毫秒就拒绝。
 *      发弹幕是同步处理的：一条慢正则 × 高频弹幕 = 整个服务卡住，所以宁可在这里拦住。
 *      试跑放在独立线程里，是因为「灾难性回溯」的正则一旦跑起来主线程拦不住它，只能从外面把它杀掉。
 */

export type SensitiveWordCheck = { ok: true; word: string } | { ok: false; error: string };

/** 试跑用的输入：都是弹幕最长 30 字的 1.5～2 倍长度，覆盖常见的回溯爆炸形态 */
export const SENSITIVE_PROBES: readonly string[] = [
  "a".repeat(48),
  `${"a".repeat(47)}!`,
  "ab".repeat(24),
  `${"ab".repeat(23)}c`,
  "a ".repeat(24),
  `${"a ".repeat(23)}b`,
  " ,".repeat(24),
  `${" ,".repeat(23)}.`,
  "啊".repeat(48),
  `${"啊".repeat(47)}。`,
  "一二三".repeat(16),
  `${"一二三".repeat(15)}x`,
  "xyz,xyz,xyz,xyz,xyz,xyz,xyz,xyz,xyz,xyz,xyz,!",
  "\u0000a".repeat(24),
];

/** 单条试跑的时间上限（毫秒） */
export const SENSITIVE_PROBE_BUDGET_MS = 50;
/** 独立线程的硬超时（毫秒）：超过直接判不安全并杀掉线程 */
const WORKER_TIMEOUT_MS = 2000;

// 用动态 import 取依赖：不管这个线程按 CommonJS 还是 ESM 跑都能工作
const WORKER_CODE = `
Promise.all([import("node:worker_threads"), import("node:perf_hooks")]).then(([{ parentPort, workerData }, { performance }]) => {
  const re = new RegExp(workerData.source, workerData.flags.includes("g") ? workerData.flags : workerData.flags + "g");
  const times = workerData.probes.map((p) => {
    re.lastIndex = 0;
    const t0 = performance.now();
    re.test(p);
    return performance.now() - t0;
  });
  parentPort.postMessage(times);
});
`;

/** 在独立线程里试跑，返回每条输入各花了多少毫秒；线程卡死 / 起不来 / 出错返回 null */
export function timeRegexInWorker(source: string, flags: string): Promise<number[] | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let worker: Worker | undefined;
    const finish = (out: number[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker?.terminate();
      resolve(out);
    };
    try {
      worker = new Worker(WORKER_CODE, {
        eval: true,
        workerData: { source, flags, probes: SENSITIVE_PROBES },
      });
    } catch {
      finish(null);
      return;
    }
    timer = setTimeout(() => finish(null), WORKER_TIMEOUT_MS);
    worker.on("message", (times: unknown) =>
      finish(Array.isArray(times) ? times.map((t) => Number(t) || 0) : null),
    );
    worker.on("error", () => finish(null));
    worker.on("exit", () => finish(null));
  });
}

/** 后台添加敏感词前的完整校验（返回去掉首尾空格之后的词条） */
export async function validateSensitiveWord(raw: string): Promise<SensitiveWordCheck> {
  const compiled = compileSensitiveWord(raw);
  if (!compiled.ok) return compiled;
  if (!compiled.regex || !isRegexEntry(compiled.source)) return { ok: true, word: compiled.source };

  const slash = compiled.source.lastIndexOf("/");
  const flags = compiled.source.slice(slash + 1).replace(/[gy]/g, "");
  const times = await timeRegexInWorker(compiled.source.slice(1, slash), flags);
  if (!times) {
    return { ok: false, error: "这个正则试跑时卡住了（会把服务器拖死），不能用" };
  }
  const worst = Math.max(...times);
  if (worst > SENSITIVE_PROBE_BUDGET_MS) {
    return {
      ok: false,
      error: `这个正则匹配一段 48 个字的内容要 ${Math.round(worst)} 毫秒（上限 ${SENSITIVE_PROBE_BUDGET_MS} 毫秒），会把服务器拖慢，请换一种写法`,
    };
  }
  return { ok: true, word: compiled.source };
}

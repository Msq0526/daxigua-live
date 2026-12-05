/**
 * 比较两个点分数字版本号（与服务端 apps/server/src/system/app-latest.ts 的 compareVersions 语义一致）：
 * a < b 返回 -1，相等返回 0，a > b 返回 1。
 * 逐段按数值比较（1.10.0 > 1.9.0，不是字符串比较）；段数不同的，缺的段按 0 算（1.5 等于 1.5.0）；
 * 认不出 / 负数的段按 0 处理，所以对任何输入都不抛错。
 */
export function compareVersions(a: string, b: string): number {
  const as = a.split(".");
  const bs = b.split(".");
  const n = Math.max(as.length, bs.length);
  for (let i = 0; i < n; i++) {
    const d = segmentOf(as[i]) - segmentOf(bs[i]);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

function segmentOf(part: string | undefined): number {
  const n = Number(part);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

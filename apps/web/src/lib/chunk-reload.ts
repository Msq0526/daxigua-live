/**
 * 部署健壮性：新构建发布后，旧页面持有的 chunk 文件名已失效，
 * 懒加载路由时 vite 会抛 "Failed to fetch dynamically imported module"，
 * React 整树卸载 → 页面白/黑屏，用户必须手动刷新。
 * 这里捕获该类失败自动强刷一次（sessionStorage 防循环），用户无感恢复。
 */
const FLUSH_KEY = "chunk_reload_at";

export function installChunkReloadGuard(): void {
  const hasRecent = (() => {
    try {
      const at = Number(sessionStorage.getItem(FLUSH_KEY) ?? 0);
      return at > 0 && Date.now() - at < 10_000;
    } catch {
      return false;
    }
  })();

  window.addEventListener("error", (e) => {
    const target = e.target as HTMLElement | null;
    // 脚本/资源加载失败（动态 chunk）
    const src = (target as HTMLScriptElement | null)?.src ?? "";
    const isAsset = /\.(js|mjs|css)(\?|$)/.test(src);
    const msg = (e as ErrorEvent).message ?? "";
    const isDynamicImport =
      /dynamically imported module|Importing a module script|Failed to fetch/i.test(msg);
    if (!isAsset && !isDynamicImport) return;
    if (hasRecent) return; // 10s 内已刷过，不再循环
    try {
      sessionStorage.setItem(FLUSH_KEY, String(Date.now()));
    } catch {
      /* ignore */
    }
    window.location.reload();
  });

  window.addEventListener("unhandledrejection", (e) => {
    const reason = String((e as PromiseRejectionEvent).reason ?? "");
    if (
      /dynamically imported module|Importing a module script|Failed to fetch dynamically/i.test(
        reason,
      )
    ) {
      if (hasRecent) return;
      try {
        sessionStorage.setItem(FLUSH_KEY, String(Date.now()));
      } catch {
        /* ignore */
      }
      window.location.reload();
    }
  });
}

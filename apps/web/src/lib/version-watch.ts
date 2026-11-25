/**
 * 版本漂移检测：发新版后，用户浏览器里还开着旧页面（长时间不刷新的标签页）。
 * 旧页面引用的 chunk 文件名已被新构建覆盖，任何懒加载（切 tab、开弹窗）都会失败——
 * 表现为「按钮点了没反应」。chunk-reload.ts 只兜动态导入崩溃，这里做主动检测：
 * 每 60s 拉一次 /api/version，与启动时的值不一致 → 顶部挂提示条「发现新版本，点击刷新」。
 */

const FLUSH_KEY = "dxg_version";

async function fetchServerVersion(): Promise<string | null> {
  try {
    const res = await fetch("/api/system/version", { cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { version?: string } };
    return body.data?.version ?? null;
  } catch {
    return null;
  }
}

function mountBanner() {
  if (document.getElementById("dxg-new-version-banner")) return;
  const bar = document.createElement("div");
  bar.id = "dxg-new-version-banner";
  bar.textContent = "🚀 平台已更新到新版本，点击刷新以获得最新功能";
  bar.style.cssText = [
    "position:fixed",
    "top:0",
    "left:0",
    "right:0",
    "z-index:9999",
    "padding:10px 16px",
    "text-align:center",
    "cursor:pointer",
    "font-size:14px",
    "font-weight:600",
    "color:#fff",
    "background:linear-gradient(90deg,#f97316,#ef4444)",
    "box-shadow:0 4px 16px rgba(0,0,0,.25)",
  ].join(";");
  bar.onclick = () => window.location.reload();
  document.body.appendChild(bar);
}

export function installVersionWatcher(initialVersion: string): void {
  try {
    sessionStorage.setItem(FLUSH_KEY, initialVersion);
  } catch {
    /* ignore */
  }
  // 基线以「第一次成功拉到的服务端版本」为准：启动值可能只是时间戳（index.html 没注入版本时），
  // 直接拿它跟构建哈希比会永远不相等，修好接口后就会每分钟弹一次「已更新」。
  let baseline: string | null = null;
  const tick = async () => {
    if (document.getElementById("dxg-new-version-banner")) return;
    const v = await fetchServerVersion();
    if (!v) return;
    if (!baseline) {
      baseline = v;
      return;
    }
    if (v !== baseline) mountBanner();
  };
  void tick();
  setInterval(tick, 60_000);
}

// 启动版本：优先读 index.html 模板注入的全局（下次构建可接 CI 注入），缺省用启动时间戳
export function bootstrapVersion(): string {
  return (
    (window as unknown as { __DXG_VERSION__?: string }).__DXG_VERSION__ ??
    String(Date.now())
  );
}

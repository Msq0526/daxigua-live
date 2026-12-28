#!/usr/bin/env node
/**
 * app 容器的守护进程（由 docker 的 init 再包一层，负责回收孤儿进程）。
 *
 * 同一个容器里跑三个进程——MediaMTX（流媒体）、平台服务、录播 Worker，共用同一个网络命名空间：
 * 互相之间都用 127.0.0.1，和裸机部署是同一种拓扑（后端写死了 127.0.0.1，流鉴权也信任本机回环）。
 * 配置了 LOCALPAY_* 时还会多一个 pay-local-api（本地支付回调接口，127.0.0.1:3100）。
 *
 * 为什么放进一个容器，而不是三个容器「加入 app 的网络」：
 *   Docker 规定被加入的容器必须先运行。docker compose restart（并发重启）、宿主机重启后自动拉起、
 *   或者单独 up 某几个服务时，加入方很容易在 app 还没起来的时候启动——直接失败并停在 exited，
 *   流媒体和录播就没人拉起来了。实测 docker compose restart 就会把它们留在 exited 状态。
 *
 * 行为：
 *   - 启动：MediaMTX → 数据库迁移 / 同步机器人账号 → 平台服务、录播 Worker
 *   - MediaMTX / Worker 意外退出：2 秒后重新拉起（流媒体短暂中断，正在推的流需要重连）
 *   - 平台服务退出：整个容器退出（非零），由 restart 策略拉起
 *   - SIGTERM / SIGINT：三个进程一起优雅退出（compose 里给了 30 秒宽限期）
 */
import { spawn } from "node:child_process";

const APP_ROOT = "/app";
const RESTART_DELAY_MS = 2000;
const STOP_WAIT_MS = 25000;

const PROGS = [
  { name: "mediamtx", cmd: process.env.MEDIAMTX_BIN || "mediamtx", args: [process.env.MEDIAMTX_CONF || "/etc/mediamtx/mediamtx.yml"], critical: false },
  { name: "server", cmd: "node", args: ["apps/server/dist/main.js"], critical: true },
  { name: "worker", cmd: "node", args: ["apps/worker/dist/main.js"], critical: false },
];

// 本地支付接口（services/pay-local-api）：只有 LOCALPAY_* 配好时才启动。
// 与平台服务在同一个容器里走 127.0.0.1:3100；对外只由 Caddy 暴露 /api/pay/notify 一个路径。
const payapiReady = Boolean(
  process.env.LOCALPAY_MID &&
    process.env.LOCALPAY_SECRET &&
    process.env.LOCALPAY_CHANNEL_CODE &&
    process.env.LOCALPAY_API_KEY,
);
if (payapiReady) {
  PROGS.splice(1, 0, {
    name: "payapi",
    cmd: "node",
    args: ["src/server.js"],
    cwd: `${APP_ROOT}/services/pay-local-api`,
    critical: false,
    env: {
      ...process.env,
      // app 容器内部监听；3100 不发布到宿主机。HOST 非回环会强制要求 LOCALPAY_API_KEY
      LOCALPAY_HOST: "0.0.0.0",
      LOCALPAY_PORT: "3100",
      // 验签后的回调只转发给同容器内的平台服务，不再绕公网
      LOCALPAY_CALLBACK_FORWARD_URL: "http://127.0.0.1:3000/api/payment/callback/localpay",
      PAYAPI_ENV_FILE: "",
    },
  });
}

const procs = new Map(); // name → ChildProcess
let stopping = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[supervisor] ${msg}`);

/** 子进程的输出逐行加上 [名字] 前缀，三个进程的日志混在一个 docker logs 里也能分清 */
function forward(name, stream, toStderr) {
  const out = toStderr ? process.stderr : process.stdout;
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      out.write(`[${name}] ${buf.slice(0, i).replace(/\r$/, "")}\n`);
      buf = buf.slice(i + 1);
    }
  });
  stream.on("end", () => {
    if (buf) out.write(`[${name}] ${buf.endsWith("\n") ? buf : `${buf}\n`}`);
    buf = "";
  });
}

function start(p) {
  if (stopping || procs.has(p.name)) return;
  const child = spawn(p.cmd, p.args, {
    cwd: p.cwd ?? APP_ROOT,
    env: p.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  forward(p.name, child.stdout, false);
  forward(p.name, child.stderr, true);
  procs.set(p.name, child);
  child.on("error", (e) => {
    procs.delete(p.name);
    log(`${p.name} 无法启动：${e.message}`);
    if (!stopping) setTimeout(() => start(p), RESTART_DELAY_MS * 2).unref();
  });
  child.on("exit", (code, signal) => {
    procs.delete(p.name);
    if (stopping) return;
    log(`${p.name} 已退出（code=${code ?? "-"} signal=${signal ?? "-"}）`);
    if (p.critical) {
      // 平台服务不在了，容器继续跑没有意义：整体退出，让 restart 策略按正常流程重新初始化
      void shutdown(code || 1);
      return;
    }
    setTimeout(() => start(p), RESTART_DELAY_MS).unref();
  });
}

/** 运行一次性脚本（迁移等）：输出直接透传，失败则抛错 */
function runOnce(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: APP_ROOT, env: process.env, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} 退出码 ${code}`))));
  });
}

async function init() {
  if (process.env.DXG_SKIP_INIT === "1") return;
  log("数据库迁移（只执行没跑过的）…");
  // 连不上数据库时脚本自己会重试（约 1 分钟）；仍失败就抛错 → 容器退出重试，不会带着没迁移完的库对外服务
  await runOnce("node", ["apps/server/scripts/migrate.mjs"]);
  // 没配 SYNC_BOT_PASS 时脚本自己会跳过
  await runOnce("node", ["apps/server/scripts/ensure-sync-bot.mjs"]);
}

async function shutdown(exitCode) {
  if (stopping) return;
  stopping = true;
  for (const c of procs.values()) {
    try {
      c.kill("SIGTERM");
    } catch {
      /* 已退出 */
    }
  }
  const deadline = Date.now() + STOP_WAIT_MS;
  while (procs.size > 0 && Date.now() < deadline) await sleep(250);
  for (const c of procs.values()) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* 已退出 */
    }
  }
  log("已停止");
  process.exit(exitCode);
}

process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));

async function main() {
  // MediaMTX 不依赖数据库，先起来；平台服务的对账循环启动后会自己去连它
  start(PROGS[0]);
  try {
    await init();
  } catch (e) {
    log(`初始化失败：${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  for (const p of PROGS.slice(1)) start(p);
  log(`已启动：${PROGS.map((p) => p.name).join(" / ")}`);
}

main().catch((e) => {
  log(`启动失败：${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exit(1);
});

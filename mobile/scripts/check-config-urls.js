/**
 * App 配置模块的地址拼接检查（不需要手机 / 模拟器）。
 * 把真实的 src/config.ts 编译后在 Node 里跑（替换掉 react-native 依赖），断言各种服务器地址下
 * API 地址 / 流地址（WHEP、HLS）/ 静态资源地址都拼得对。
 *
 * 背景：App 没有测试框架，而「服务器地址带端口时流地址被拼成 192.168.1.104:3000:8889」这种错误
 * 类型检查抓不到，直到真机开播才暴露（MalformedURLException）。改过 config.ts 就跑一下：
 *   npm run test          （在 mobile 目录；打包脚本每次构建前也会跑）
 */
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const mobile = path.resolve(__dirname, "..");
const req = createRequire(path.join(mobile, "package.json"));
const ts = req("typescript");

const src = fs.readFileSync(path.join(mobile, "src/config.ts"), "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;

const storage = new Map();
const stubs = {
  "react-native": { NativeModules: {}, Platform: { OS: "android" } },
  "@react-native-async-storage/async-storage": {
    getItem: async (k) => storage.get(k) ?? null,
    setItem: async (k, v) => void storage.set(k, v),
    removeItem: async (k) => void storage.delete(k),
  },
};
const mod = { exports: {} };
new Function("require", "module", "exports", js)((name) => {
  if (!(name in stubs)) throw new Error("unexpected import " + name);
  return stubs[name];
}, mod, mod.exports);
const cfg = mod.exports;

let failed = 0;
const check = (name, actual, expected) => {
  const pass = actual === expected;
  if (!pass) failed += 1;
  console.log(`${pass ? "PASS" : "FAIL"} | ${name}${pass ? "" : ` | 期望 ${expected}，实际 ${actual}`}`);
};

(async () => {
  // 1) 局域网 + 端口（真机联调 / IP 部署）：出过 3000:8889 的非法地址
  await cfg.setServerUrl("http://192.168.1.104:3000");
  check("已配置", cfg.serverConfigured(), true);
  check("API", cfg.apiBase(), "http://192.168.1.104:3000/api");
  check("Socket", cfg.socketBase(), "http://192.168.1.104:3000");
  check("WHEP（localhost:8889 → 服务器:8889）", cfg.normalizeWhep("http://localhost:8889/room_1/whep"), "http://192.168.1.104:8889/room_1/whep");
  check("WHEP 带凭据", cfg.normalizeWhep("http://localhost:8889/pv_1/whep?tok=abc"), "http://192.168.1.104:8889/pv_1/whep?tok=abc");
  check("HLS 相对地址", cfg.normalizeMediaUrl("/hls/room_1/index.m3u8"), "http://192.168.1.104:3000/hls/room_1/index.m3u8");
  check("HLS 绝对 localhost:3000", cfg.normalizeMediaUrl("http://127.0.0.1:3000/hls/a/index.m3u8"), "http://192.168.1.104:3000/hls/a/index.m3u8");
  check("第三方直链原样", cfg.normalizeMediaUrl("http://tv.example.com/live.flv?sign=1"), "http://tv.example.com/live.flv?sign=1");
  check("静态资源", cfg.absoluteUrl("/assets/a.png"), "http://192.168.1.104:3000/assets/a.png");
  check("服务端下发的流地址（WHIP 带令牌）", cfg.normalizeStreamUrl("http://localhost:8889/pvo_1/whip?tok=PUB"), "http://192.168.1.104:8889/pvo_1/whip?tok=PUB");
  check("播放凭据：WHEP", cfg.withPlayToken("http://192.168.1.104:8889/room_1/whep", "SID"), "http://192.168.1.104:8889/room_1/whep?tok=SID");
  check("播放凭据：HLS", cfg.withPlayToken("http://192.168.1.104:3000/hls/room_1/index.m3u8", "SID"), "http://192.168.1.104:3000/hls/room_1/index.m3u8?tok=SID");
  check("播放凭据：第三方直链不带", cfg.withPlayToken("http://tv.example.com/live.flv?sign=1", "SID"), "http://tv.example.com/live.flv?sign=1");
  check("播放凭据：已有凭据不重复", cfg.withPlayToken("http://192.168.1.104:8889/room_1/whip?tok=PUB", "SID"), "http://192.168.1.104:8889/room_1/whip?tok=PUB");
  check("mediaSecure", cfg.mediaSecure(), false);

  // 2) HTTPS 域名（正式部署）
  await cfg.setServerUrl("https://live.example.com");
  check("API（https）", cfg.apiBase(), "https://live.example.com/api");
  check("WHEP 跟着走 https", cfg.normalizeWhep("http://localhost:8889/room_1/whep"), "https://live.example.com:8889/room_1/whep");
  check("同域反代的地址不动", cfg.normalizeWhep("https://live.example.com/room_1/whep"), "https://live.example.com/room_1/whep");
  check("mediaSecure（https）", cfg.mediaSecure(), true);
  check("HLS（https）", cfg.normalizeMediaUrl("/hls/a/index.m3u8"), "https://live.example.com/hls/a/index.m3u8");

  // 3) 没配置服务器地址、打包时也没写死（全新安装）：什么都不知道，不能落回 10.0.2.2
  await cfg.setServerUrl(null);
  check("未配置：serverConfigured=false", cfg.serverConfigured(), false);
  check("未配置：apiBase 不含 10.0.2.2", /10\.0\.2\.2|localhost/.test(cfg.apiBase()), false);

  // 4) 地址规范化
  check("规范化：补协议、去路径", cfg.normalizeServerUrl("192.168.1.104:3000/app"), "http://192.168.1.104:3000");
  check("规范化：https 原样", cfg.normalizeServerUrl(" https://live.example.com/ "), "https://live.example.com");
  check("规范化：拒绝 localhost", cfg.normalizeServerUrl("http://localhost:3000"), null);
  check("规范化：拒绝乱填", cfg.normalizeServerUrl("javascript:alert(1)"), null);
  check("规范化：拒绝空", cfg.normalizeServerUrl("   "), null);

  // 5) 重新读取（重启后）
  await cfg.setServerUrl("http://10.0.0.9:3000");
  console.log(`${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();

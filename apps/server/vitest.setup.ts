// vitest setup：在 worker 进程内、每个测试文件模块求值前执行。
// 部分 worker 环境（Windows fork pool）不继承 shell/config 进程的环境变量，
// 这里从仓库根 .env 补齐缺失变量（.env 已 gitignore；CI/无 .env 时行为不变）。
// 已显式设置的变量优先，不覆盖。
// 注：不引 dotenv 包——setup 文件经 vite 转换时 CJS named import 不可靠，手写解析零依赖。
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const envPath = resolve(process.cwd(), "../../.env");
if (existsSync(envPath)) {
  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    // 跳过注释与空行；只接受 KEY=VALUE 形态
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

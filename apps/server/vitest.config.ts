import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.spec.ts", "src/**/*.test.ts"],
    // worker 内先补齐环境变量（仓库根 .env，已 gitignore），再求值被测模块
    setupFiles: ["./vitest.setup.ts"],
  },
});

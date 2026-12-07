import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cpuAdaptiveMaxTotalPulls,
  effectiveImportConcurrency,
  effectiveMaxTotalPulls,
} from "./import-platforms";

/**
 * 外部源拉流资源上限（用户要求：默认上限不能太小，否则在播的频道会被挡在门外）：
 * - CPU 自适应默认至少 50 路；
 * - 生效值仍可被显式 MAX_TOTAL_PULLS 覆盖（资源限制，与观众数无关）。
 * 不连任何外部依赖。
 */
describe("外部拉流资源上限默认值", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("CPU 自适应默认至少 50 路", () => {
    expect(cpuAdaptiveMaxTotalPulls()).toBeGreaterThanOrEqual(50);
  });

  it("默认生效上限至少 50（不再落到旧的 12 路低配默认）", () => {
    vi.stubEnv("MAX_TOTAL_PULLS", "");
    expect(effectiveMaxTotalPulls()).toBeGreaterThanOrEqual(50);
  });

  it("显式 MAX_TOTAL_PULLS 仍生效（可调低/调高）", () => {
    vi.stubEnv("MAX_TOTAL_PULLS", "80");
    expect(effectiveMaxTotalPulls()).toBe(80);
    vi.stubEnv("MAX_TOTAL_PULLS", "12");
    expect(effectiveMaxTotalPulls()).toBe(12);
  });

  it("并发上限仍可按 env 配置（与总量上限独立）", () => {
    vi.stubEnv("IMPORT_CONCURRENCY", "3");
    expect(effectiveImportConcurrency()).toBe(3);
  });
});

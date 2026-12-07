import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 正则试跑「慢但没卡死」「线程起不来 / 没回话」这几条路径：
 * 用假的 Worker 精确控制每条输入的耗时，不依赖机器快慢。
 */
const fake = vi.hoisted(() => ({
  /** 试跑线程回话：每条输入各花了多少毫秒；null = 不回话（卡死） */
  times: [1, 2, 3] as number[] | null,
  /** 回的不是数字数组 */
  garbage: false,
  error: false,
  terminated: 0,
}));

vi.mock("node:worker_threads", () => ({
  Worker: class {
    on(ev: string, cb: (v: unknown) => void) {
      if (ev === "message" && !fake.error && fake.times !== null) {
        queueMicrotask(() => cb(fake.garbage ? { slow: true } : fake.times));
      }
      if (ev === "error" && fake.error) queueMicrotask(() => cb(new Error("SyntaxError")));
      return this;
    }
    terminate() {
      fake.terminated += 1;
      return Promise.resolve(0);
    }
  },
}));

import { validateSensitiveWord } from "./sensitive-words";

beforeEach(() => {
  fake.times = [1, 2, 3];
  fake.garbage = false;
  fake.error = false;
  fake.terminated = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("正则试跑超时 / 异常", () => {
  it("有一条输入超过 50 毫秒 → 拒绝，并说明花了多久", async () => {
    fake.times = [1, 2, 70, 3];
    expect(await validateSensitiveWord("/薇\\s*信/i")).toEqual({
      ok: false,
      error: "这个正则匹配一段 48 个字的内容要 70 毫秒（上限 50 毫秒），会把服务器拖慢，请换一种写法",
    });
  });

  it("都在上限内 → 通过；正好 50 毫秒也算过", async () => {
    fake.times = [30, 50];
    expect(await validateSensitiveWord("/薇\\s*信/i")).toEqual({ ok: true, word: "/薇\\s*信/i" });
  });

  it("线程没回话 / 回的东西不对 / 报错 / 起不来 → 按不安全处理", async () => {
    fake.times = null;
    expect(await validateSensitiveWord("/薇\\s*信/i")).toEqual({
      ok: false,
      error: "这个正则试跑时卡住了（会把服务器拖死），不能用",
    });
    fake.times = [1, 2];
    fake.garbage = true;
    expect(await validateSensitiveWord("/薇\\s*信/i")).toMatchObject({ ok: false, error: expect.stringContaining("卡住了") });
    fake.garbage = false;
    fake.error = true;
    expect(await validateSensitiveWord("/薇\\s*信/i")).toMatchObject({ ok: false, error: expect.stringContaining("卡住了") });
    // 试跑完线程都已被回收
    expect(fake.terminated).toBe(3);
  });

  it("试跑线程卡死：2 秒硬超时，到点判不安全并杀线程", async () => {
    vi.useFakeTimers();
    fake.times = null;
    const pending = validateSensitiveWord("/a+b/");
    await vi.advanceTimersByTimeAsync(1999);
    expect(fake.terminated).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining("卡住了") });
    expect(fake.terminated).toBe(1);
  });

  it("关键字不走试跑", async () => {
    expect(await validateSensitiveWord("赌博")).toEqual({ ok: true, word: "赌博" });
    expect(fake.terminated).toBe(0);
  });
});

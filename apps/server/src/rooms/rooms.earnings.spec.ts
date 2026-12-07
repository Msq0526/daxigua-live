import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * /room/my-sessions 与 /room/my-earnings 的控制器契约：
 *   - my-sessions 只返回业务数据 { items, total }，由全局 TransformInterceptor 统一包一层；
 *     控制器里再手写 { code, data } 会让客户端拿到 data.data（场次永远空）
 *   - my-earnings 支持 range=today|yesterday|month|lastMonth / custom + date|month / from+to，
 *     并把解析好的范围交给 live-session-store 汇总
 * 这里 mock 掉 store 与三个注入的服务，只验控制器边界。
 */
const store = vi.hoisted(() => ({
  listLiveSessions: vi.fn(),
  summarizeLiveEarnings: vi.fn(),
  earningsPresetRange: vi.fn(),
  earningsDayRange: vi.fn(),
  earningsMonthRange: vi.fn(),
  shanghaiDateKey: vi.fn(),
}));
vi.mock("../common/live-session-store", () => store);

vi.mock("./rooms.service", () => ({ RoomsService: class {} }));
vi.mock("./thumbnail.service", () => ({ ThumbnailService: class {} }));
vi.mock("./on-demand-pull.service", () => ({ OnDemandPullService: class {} }));

import { RoomsController } from "./rooms.controller";

const req = { user: { sub: "u1" } } as never;
const ctrl = () => new RoomsController({} as never, {} as never, {} as never);

const RANGE = {
  from: Date.UTC(2026, 11, 6, 16, 0, 0),
  to: Date.UTC(2026, 11, 7, 16, 0, 0),
  label: "2026-12-07",
};

beforeEach(() => {
  vi.clearAllMocks();
  store.earningsPresetRange.mockReturnValue(RANGE);
  store.earningsDayRange.mockReturnValue(RANGE);
  store.earningsMonthRange.mockReturnValue(RANGE);
  store.shanghaiDateKey.mockReturnValue("2026-12-07");
  store.summarizeLiveEarnings.mockResolvedValue({
    ...RANGE,
    totalCoins: 0,
    sessionCount: 0,
    giftCount: 0,
    avgCoins: 0,
    daily: [],
    sessions: [],
  });
});

describe("GET /room/my-sessions", () => {
  it("返回 { items, total }，不再手写 code/data（避免被拦截器包成两层）", async () => {
    const items = [{ id: "ls_1", gift_total: 10 }];
    store.listLiveSessions.mockResolvedValue({ items, total: 1 });

    const out = await ctrl().mySessions(req, "2", "50");

    expect(store.listLiveSessions).toHaveBeenCalledWith("u1", { page: 2, pageSize: 50 });
    expect(out).toEqual({ items, total: 1 });
    expect(out).not.toHaveProperty("code");
    expect(out).not.toHaveProperty("data");
  });

  it("未传分页参数时默认第 1 页、每页 20 条", async () => {
    store.listLiveSessions.mockResolvedValue({ items: [], total: 0 });
    await ctrl().mySessions(req, undefined, undefined);
    expect(store.listLiveSessions).toHaveBeenCalledWith("u1", { page: 1, pageSize: 20 });
  });
});

describe("GET /room/my-earnings", () => {
  it("默认今天，并把 ownerId + 解析好的范围交给汇总", async () => {
    await ctrl().myEarnings(req, undefined, undefined, undefined, undefined, undefined);
    expect(store.earningsPresetRange).toHaveBeenCalledWith("today");
    expect(store.summarizeLiveEarnings).toHaveBeenCalledWith("u1", RANGE);
  });

  it("预设范围 today / yesterday / month / lastMonth", async () => {
    for (const range of ["today", "yesterday", "month", "lastMonth"]) {
      vi.clearAllMocks();
      store.earningsPresetRange.mockReturnValue(RANGE);
      store.summarizeLiveEarnings.mockResolvedValue({});
      await ctrl().myEarnings(req, range, undefined, undefined, undefined, undefined);
      expect(store.earningsPresetRange).toHaveBeenCalledWith(range);
    }
  });

  it("自定义某一天 / 某个月", async () => {
    await ctrl().myEarnings(req, "custom", "2026-12-07", undefined, undefined, undefined);
    expect(store.earningsDayRange).toHaveBeenCalledWith("2026-12-07");
    expect(store.earningsMonthRange).not.toHaveBeenCalled();

    vi.clearAllMocks();
    store.earningsMonthRange.mockReturnValue(RANGE);
    store.summarizeLiveEarnings.mockResolvedValue({});
    await ctrl().myEarnings(req, "custom", undefined, "2026-12", undefined, undefined);
    expect(store.earningsMonthRange).toHaveBeenCalledWith("2026-12");
  });

  it("自定义范围既没给 date 也没给 month：报参数错误", async () => {
    await expect(
      ctrl().myEarnings(req, "custom", undefined, undefined, undefined, undefined),
    ).rejects.toMatchObject({ code: 2002 });
    expect(store.summarizeLiveEarnings).not.toHaveBeenCalled();
  });

  it("date 和 month 同时给：报参数错误", async () => {
    await expect(
      ctrl().myEarnings(req, "custom", "2026-12-07", "2026-12", undefined, undefined),
    ).rejects.toMatchObject({ code: 2002 });
  });

  it("非法自定义日期：报参数错误", async () => {
    store.earningsDayRange.mockReturnValue(null);
    await expect(
      ctrl().myEarnings(req, "custom", "2026-02-30", undefined, undefined, undefined),
    ).rejects.toMatchObject({ code: 2002 });
  });

  it("from/to 任意区间：from 含、to 不含，优先于 range", async () => {
    await ctrl().myEarnings(req, "today", undefined, undefined, "1000", "2000");
    expect(store.earningsPresetRange).not.toHaveBeenCalled();
    expect(store.summarizeLiveEarnings).toHaveBeenCalledWith("u1", {
      from: 1000,
      to: 2000,
      label: "2026-12-07 ~ 2026-12-07",
    });
  });

  it("from/to 缺失、非数字或 to <= from：报参数错误", async () => {
    for (const [from, to] of [
      ["abc", "2000"],
      ["1000", "abc"],
      ["2000", "1000"],
      ["1000", "1000"],
      ["", "2000"],
    ]) {
      await expect(
        ctrl().myEarnings(req, undefined, undefined, undefined, from, to),
      ).rejects.toMatchObject({ code: 2002 });
    }
    expect(store.summarizeLiveEarnings).not.toHaveBeenCalled();
  });

  it("不支持的 range：报参数错误", async () => {
    await expect(
      ctrl().myEarnings(req, "week", undefined, undefined, undefined, undefined),
    ).rejects.toMatchObject({ code: 2002 });
  });
});

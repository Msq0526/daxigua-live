import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * bili-discovery 单测（mock fetch，不连真实 B站）：
 * - URL 构造：webMain/getList 带 platform=web&page=N + UA/Referer；getRoomPlayInfo 带 room_id
 * - 多页去重：同房间号出现在多页只保留一次
 * - 在线过滤：仅 live_status===1 保留，-352/离线/异常房间跳过
 * - 重试：偶发 code!==0（-352）重试后成功；连续失败返回空
 */

const LIST_URL = "https://api.live.bilibili.com/xlive/web-interface/v1/webMain/getList";
const PLAY_INFO_URL = "https://api.live.bilibili.com/xlive/web-room/v1/index/getRoomPlayInfo";

/** 构造 mock 响应 */
function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as unknown as Response;
}

function listPayload(rooms: Array<{ roomid: number; title: string; uname: string; area_v2_name: string }>) {
  return { code: 0, data: { recommend_room_list: rooms } };
}

function playPayload(liveStatus: number) {
  return { code: 0, data: { live_status: liveStatus } };
}

describe("discoverBiliRooms", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => jsonResponse(listPayload([])));
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("URL 构造：getList 带 platform=web&page=N，带 UA + Referer", async () => {
    fetchMock.mockResolvedValue(jsonResponse(listPayload([])));
    await import("./bili-discovery").then((m) => m.discoverBiliRooms({ pages: 1, concurrency: 1 }));
    // 只有 getList 被调（无候选 → 不调 playInfo）
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain(LIST_URL);
    expect(url).toContain("platform=web");
    expect(url).toContain("page=1");
    const headers = init.headers as Record<string, string>;
    expect(headers["User-Agent"]).toContain("Mozilla/5.0");
    expect(headers["Referer"]).toBe("https://live.bilibili.com");
  });

  it("多页去重：同房间号跨页只保留一次，且确认在线才保留", async () => {
    const m = await import("./bili-discovery");
    const page1 = listPayload([
      { roomid: 1001, title: "主播A", uname: "a", area_v2_name: "英雄联盟" },
      { roomid: 1002, title: "主播B", uname: "b", area_v2_name: "户外" },
    ]);
    const page2 = listPayload([
      { roomid: 1001, title: "主播A", uname: "a", area_v2_name: "英雄联盟" }, // 重复
      { roomid: 1003, title: "主播C", uname: "c", area_v2_name: "音乐" },
    ]);
    fetchMock
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(page2));
    // 1001 在线、1002 离线、1003 在线
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("getRoomPlayInfo")) {
        const rid = String(url).match(/room_id=(\d+)/)?.[1];
        return jsonResponse(playPayload(rid === "1001" || rid === "1003" ? 1 : 0));
      }
      return jsonResponse(listPayload([]));
    });

    const rooms = await m.discoverBiliRooms({ pages: 2, concurrency: 1 });
    expect(rooms.map((r) => r.roomId).sort()).toEqual(["1001", "1003"]);
    // 1001 跨页重复 → 只确认一次在线
    const playCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes("getRoomPlayInfo"));
    expect(playCalls).toHaveLength(3);
  });

  it("playInfo 确认带 room_id 参数（在线二次确认）", async () => {
    const m = await import("./bili-discovery");
    fetchMock
      .mockResolvedValueOnce(jsonResponse(listPayload([{ roomid: 2001, title: "T", uname: "u", area_v2_name: "A" }])))
      .mockResolvedValueOnce(jsonResponse(playPayload(1)));
    await m.discoverBiliRooms({ pages: 1, concurrency: 1 });
    const playCall = fetchMock.mock.calls.find((c) => String(c[0]).includes("getRoomPlayInfo"))!;
    const url = String(playCall[0]);
    expect(url).toContain(PLAY_INFO_URL);
    expect(url).toContain("room_id=2001");
    expect(url).toContain("platform=web");
  });

  it("-352 风控重试：先失败后成功（重试 2 次，退避 1s）", async () => {
    const m = await import("./bili-discovery");
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ code: -352, message: "风控" }))
      .mockResolvedValueOnce(jsonResponse(listPayload([{ roomid: 3001, title: "T", uname: "u", area_v2_name: "A" }])))
      .mockResolvedValueOnce(jsonResponse(playPayload(1)));
    const p = m.discoverBiliRooms({ pages: 1, concurrency: 1 });
    await vi.advanceTimersByTimeAsync(3000); // 覆盖退避
    const rooms = await p;
    expect(rooms.map((r) => r.roomId)).toEqual(["3001"]);
    // getList 调了 2 次（1 失败 + 1 成功）
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes("getList"))).toHaveLength(2);
  });

  it("在线确认失败/异常房间跳过，不中断整体", async () => {
    const m = await import("./bili-discovery");
    fetchMock
      .mockResolvedValueOnce(jsonResponse(listPayload([
        { roomid: 4001, title: "T1", uname: "u", area_v2_name: "A" },
        { roomid: 4002, title: "T2", uname: "u", area_v2_name: "A" },
      ])))
      // 4001 在线，4002 playInfo 抛网络异常（重试 2 次后按离线跳过）
      .mockResolvedValueOnce(jsonResponse(playPayload(1)))
      .mockRejectedValue(new Error("network"));
    const p = m.discoverBiliRooms({ pages: 1, concurrency: 1 });
    await vi.advanceTimersByTimeAsync(5000); // 覆盖 2 次退避（各 1000ms）
    const rooms = await p;
    expect(rooms.map((r) => r.roomId)).toEqual(["4001"]);
  });

  it("空列表返回空数组", async () => {
    const m = await import("./bili-discovery");
    fetchMock.mockResolvedValue(jsonResponse(listPayload([])));
    const rooms = await m.discoverBiliRooms({ pages: 2, concurrency: 1 });
    expect(rooms).toEqual([]);
  });
});

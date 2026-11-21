import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * douyu-discovery 单测（mock fetch，不连真实斗鱼）：
 * - URL 构造：gapi/rkc/directory/mixList/0_0/{page} + UA/Referer
 * - 字段映射：rid→roomId、rn→title、nn→owner、rs1→cover、c2name→area
 * - 多页去重；单页失败跳过；type!==1 非直播房间跳过
 * - code!==0（业务错误）重试后成功
 */

const LIST_BASE = "https://www.douyu.com/gapi/rkc/directory/mixList/0_0";

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function listPayload(rl: Array<Record<string, unknown>>) {
  return { code: 0, msg: "success", data: { rl } };
}

function item(rid: number, over: Record<string, unknown> = {}) {
  return {
    type: 1,
    rid,
    rn: `标题${rid}`,
    nn: `主播${rid}`,
    c2name: "和平精英",
    rs1: `https://cover/${rid}.jpg`,
    ...over,
  };
}

describe("discoverDouyuRooms", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => jsonResponse(listPayload([])));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("URL 构造：mixList/0_0/{page}，带 UA + Referer", async () => {
    const m = await import("./douyu-discovery");
    await m.discoverDouyuRooms({ pages: 1, concurrency: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${LIST_BASE}/1`);
    const headers = init.headers as Record<string, string>;
    expect(headers["User-Agent"]).toContain("Mozilla/5.0");
    expect(headers["Referer"]).toBe("https://www.douyu.com/");
  });

  it("字段映射：rid→roomId、rn→title、nn→owner、rs1→cover、c2name→area", async () => {
    const m = await import("./douyu-discovery");
    fetchMock.mockResolvedValue(jsonResponse(listPayload([item(291514)])));
    const rooms = await m.discoverDouyuRooms({ pages: 1 });
    expect(rooms).toEqual([
      {
        roomId: "291514",
        title: "标题291514",
        cover: "https://cover/291514.jpg",
        owner: "主播291514",
        area: "和平精英",
      },
    ]);
  });

  it("rn 为空时 `主播名+的直播间` 兜底", async () => {
    const m = await import("./douyu-discovery");
    fetchMock.mockResolvedValue(jsonResponse(listPayload([item(1, { rn: "" })])));
    const rooms = await m.discoverDouyuRooms({ pages: 1 });
    expect(rooms[0].title).toBe("主播1的直播间");
  });

  it("多页去重 + 翻页 URL 递增", async () => {
    const m = await import("./douyu-discovery");
    fetchMock
      .mockResolvedValueOnce(jsonResponse(listPayload([item(1), item(2)])))
      .mockResolvedValueOnce(jsonResponse(listPayload([item(2), item(3)])));
    const rooms = await m.discoverDouyuRooms({ pages: 2, concurrency: 1 });
    expect(rooms.map((r) => r.roomId)).toEqual(["1", "2", "3"]);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual([`${LIST_BASE}/1`, `${LIST_BASE}/2`]);
  });

  it("type!==1 非直播房间跳过；rid 缺失跳过", async () => {
    const m = await import("./douyu-discovery");
    fetchMock.mockResolvedValue(
      jsonResponse(listPayload([item(5), item(6, { type: 2 }), { nn: "无rid" }])),
    );
    const rooms = await m.discoverDouyuRooms({ pages: 1 });
    expect(rooms.map((r) => r.roomId)).toEqual(["5"]);
  });

  it("单页失败跳过不中断", async () => {
    const m = await import("./douyu-discovery");
    fetchMock
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(jsonResponse(listPayload([item(9)])));
    const rooms = await m.discoverDouyuRooms({ pages: 2, concurrency: 1 });
    expect(rooms.map((r) => r.roomId)).toEqual(["9"]);
  });

  it("code!==0 业务错误重试 1 次后成功", async () => {
    const m = await import("./douyu-discovery");
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ code: -1, msg: "busy" }))
      .mockResolvedValueOnce(jsonResponse(listPayload([item(7)])));
    const rooms = await m.discoverDouyuRooms({ pages: 1, concurrency: 1 });
    expect(rooms.map((r) => r.roomId)).toEqual(["7"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("空列表返回空数组", async () => {
    const m = await import("./douyu-discovery");
    fetchMock.mockResolvedValue(jsonResponse(listPayload([])));
    const rooms = await m.discoverDouyuRooms({ pages: 2 });
    expect(rooms).toEqual([]);
  });
});

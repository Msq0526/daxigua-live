import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * huya-discovery 单测（mock fetch，不连真实虎牙）：
 * - URL 构造：cache.php?m=LiveList&do=getLiveListByPage&tagAll=1&page=N + UA/Referer
 * - 字段映射：profileRoom→roomId、roomName/introduction→title、nick→owner、screenshot→cover
 * - 多页去重：同房间号跨页只保留一次
 * - 单页失败跳过不中断；profileRoom 缺失/为 0 的条目跳过
 */

const LIST_URL = "https://www.huya.com/cache.php";

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function listPayload(datas: Array<Record<string, unknown>>) {
  return { status: 200, message: "", data: { pageSize: 120, totalPage: 70, datas } };
}

function item(rid: number, over: Record<string, unknown> = {}) {
  return {
    profileRoom: String(rid),
    roomName: "",
    introduction: `简介${rid}`,
    nick: `主播${rid}`,
    gameFullName: "户外",
    screenshot: `https://cover/${rid}.jpg`,
    ...over,
  };
}

describe("discoverHuyaRooms", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => jsonResponse(listPayload([])));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("URL 构造：cache.php 带 m=LiveList&do=getLiveListByPage&tagAll=1&page=N，带 UA + Referer", async () => {
    const m = await import("./huya-discovery");
    await m.discoverHuyaRooms({ pages: 1, concurrency: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain(LIST_URL);
    expect(url).toContain("m=LiveList");
    expect(url).toContain("do=getLiveListByPage");
    expect(url).toContain("tagAll=1");
    expect(url).toContain("page=1");
    const headers = init.headers as Record<string, string>;
    expect(headers["User-Agent"]).toContain("Mozilla/5.0");
    expect(headers["Referer"]).toBe("https://www.huya.com/");
  });

  it("字段映射：profileRoom→roomId、introduction 兜底 title、nick→owner、screenshot→cover、gameFullName→area", async () => {
    const m = await import("./huya-discovery");
    fetchMock.mockResolvedValue(jsonResponse(listPayload([item(573)])));
    const rooms = await m.discoverHuyaRooms({ pages: 1 });
    expect(rooms).toEqual([
      {
        roomId: "573",
        title: "简介573",
        cover: "https://cover/573.jpg",
        owner: "主播573",
        area: "户外",
      },
    ]);
  });

  it("roomName 非空时优先作为标题；roomName/introduction/gameFullName 全空时用 `主播名+的直播间` 兜底", async () => {
    const m = await import("./huya-discovery");
    fetchMock.mockResolvedValue(
      jsonResponse(
        listPayload([
          item(1, { roomName: "标题A", introduction: "简介A" }),
          item(2, { roomName: "", introduction: "", gameFullName: "" }),
        ]),
      ),
    );
    const rooms = await m.discoverHuyaRooms({ pages: 1 });
    expect(rooms[0].title).toBe("标题A");
    expect(rooms[1].title).toBe("主播2的直播间");
  });

  it("多页去重：同房间号跨页只保留一次", async () => {
    const m = await import("./huya-discovery");
    fetchMock
      .mockResolvedValueOnce(jsonResponse(listPayload([item(1), item(2)])))
      .mockResolvedValueOnce(jsonResponse(listPayload([item(1), item(3)])));
    const rooms = await m.discoverHuyaRooms({ pages: 2, concurrency: 1 });
    expect(rooms.map((r) => r.roomId)).toEqual(["1", "2", "3"]);
  });

  it("单页失败跳过不中断：page1 网络错、page2 正常 → 只返回 page2 房间", async () => {
    const m = await import("./huya-discovery");
    fetchMock
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(jsonResponse(listPayload([item(9)])));
    const rooms = await m.discoverHuyaRooms({ pages: 2, concurrency: 1 });
    expect(rooms.map((r) => r.roomId)).toEqual(["9"]);
  });

  it("profileRoom 缺失/为 0 的条目跳过", async () => {
    const m = await import("./huya-discovery");
    fetchMock.mockResolvedValue(
      jsonResponse(listPayload([item(5), item(0), { nick: "无房间号" }])),
    );
    const rooms = await m.discoverHuyaRooms({ pages: 1 });
    expect(rooms.map((r) => r.roomId)).toEqual(["5"]);
  });

  it("空列表返回空数组", async () => {
    const m = await import("./huya-discovery");
    fetchMock.mockResolvedValue(jsonResponse(listPayload([])));
    const rooms = await m.discoverHuyaRooms({ pages: 2 });
    expect(rooms).toEqual([]);
  });
});

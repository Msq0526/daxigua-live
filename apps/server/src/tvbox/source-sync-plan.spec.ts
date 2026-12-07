import { describe, expect, it } from "vitest";
import { normalizePlaybackUrl } from "./channel-dedupe";
import { MASS_REMOVAL_MIN, planSourceSync, type OwnedRoom } from "./source-sync-plan";
import type { SourceEntry } from "./source-file";

/**
 * 源清单 ↔ 平台已有内容的对比（source-sync-plan.ts，纯函数）：
 * - 按归一化的频道名认同一条频道：没变 / 换了地址原地更新 / 源里没有的移除
 * - 和别的订阅重名的不建（记重复），不碰别人的房间
 * - 点播按地址认
 * - 骤减保护：一次要删的超过一半且多于 20 个 → 这一轮不删；管理员确认后才删
 */
const entry = (name: string, url: string): SourceEntry => ({ name, url, genre: "" });
const room = (id: string, title: string, playbackUrl: string | null): OwnedRoom => ({ id, title, playbackUrl });

const base = {
  vod: [] as SourceEntry[],
  ownedVod: [],
  existingVodUrls: new Set<string>(),
  otherTitles: [] as string[],
};

describe("planSourceSync：直播频道", () => {
  it("第一次同步：全是新增", () => {
    const p = planSourceSync({
      ...base,
      live: [entry("CCTV1", "http://a/1"), entry("CCTV5", "http://a/5")],
      ownedRooms: [],
    });
    expect(p.add.map((e) => e.name)).toEqual(["CCTV1", "CCTV5"]);
    expect([p.update, p.removeRoomIds, p.kept, p.duplicated, p.removalHeld]).toEqual([[], [], 0, 0, false]);
  });

  it("没变的、换了地址的、源里没了的、新增的、和别的订阅重名的，各归各位", () => {
    const p = planSourceSync({
      ...base,
      otherTitles: ["湖南卫视"],
      live: [
        entry("CCTV1", "http://a/1"),
        entry("CCTV5 HD", "http://b/5"),
        entry("CCTV13", "http://a/13"),
        entry("湖南卫视", "http://x/hn"),
      ],
      ownedRooms: [room("r1", "CCTV1", "http://a/1"), room("r5", "CCTV5", "http://a/5"), room("r9", "CCTV9", "http://a/9")],
    });
    // 「CCTV5 HD」和「CCTV5」归一后同名：地址变了 → 原地更新，房间还是 r5
    expect(p.update).toEqual([{ roomId: "r5", url: "http://b/5" }]);
    expect(p.removeRoomIds).toEqual(["r9"]);
    expect(p.add.map((e) => e.name)).toEqual(["CCTV13"]);
    expect([p.kept, p.duplicated]).toEqual([1, 1]);
  });

  it("清单里同名多条（归一后相同，如「CCTV5」和「CCTV5 超清」）：以靠前的为准，后面的记重复", () => {
    const p = planSourceSync({
      ...base,
      live: [entry("CCTV5", "http://a/5"), entry("CCTV5 超清", "http://b/5"), entry("CCTV-5", "http://c/5")],
      ownedRooms: [],
    });
    // 归一规则只剥后缀词、不动连字符：「CCTV-5」是另一条频道
    expect(p.add.map((e) => e.url)).toEqual(["http://a/5", "http://c/5"]);
    expect(p.duplicated).toBe(1);
  });

  it("本订阅里同名多间：拿来对比的是最早的那间，其余的不动", () => {
    const p = planSourceSync({
      ...base,
      live: [entry("CCTV5", "http://a/5")],
      ownedRooms: [room("r1", "CCTV5", "http://a/5"), room("r1b", "CCTV5 超清", "http://a/5b")],
    });
    expect([p.kept, p.removeRoomIds, p.update]).toEqual([2, [], []]);
  });

  it("不同名字、同一归一化地址（含签名 query 变化）：本清单只新增一条", () => {
    const p = planSourceSync({
      ...base,
      live: [
        entry("甲台", "https://cdn.example.com/live/1.m3u8?sign=a"),
        entry("乙台", "https://CDN.EXAMPLE.COM/live/1.m3u8?sign=b"),
        entry("丙台", "https://cdn.example.com/live/2.m3u8"),
      ],
      ownedRooms: [],
    });
    expect(p.add.map((e) => e.name)).toEqual(["甲台", "丙台"]);
    expect(p.duplicated).toBe(1);
  });

  it("同一归一化地址已被别的订阅 / 外部直播源占用：不建新房", () => {
    const occupiedUrl = "https://cdn.example.com/live/1.m3u8?sign=other";
    const p = planSourceSync({
      ...base,
      live: [entry("新名字", "https://cdn.example.com/live/1.m3u8?sign=new")],
      ownedRooms: [],
      occupiedUrls: new Set([normalizePlaybackUrl(occupiedUrl)]),
    });
    expect(p.add).toEqual([]);
    expect(p.duplicated).toBe(1);
  });

  it("同名换地址：新地址没被别人占用 → 仍原地更新（保留签名轮换）", () => {
    const p = planSourceSync({
      ...base,
      live: [entry("CCTV5", "https://cdn.example.com/live/5.m3u8?sign=new")],
      ownedRooms: [room("r5", "CCTV5", "https://cdn.example.com/live/5.m3u8?sign=old")],
    });
    expect(p.update).toEqual([
      { roomId: "r5", url: "https://cdn.example.com/live/5.m3u8?sign=new" },
    ]);
  });

  it("同名换地址，但新地址已被别的房间占用：不更新、不建新房，计重复", () => {
    const occupied = new Set([normalizePlaybackUrl("https://cdn.example.com/live/9.m3u8")]);
    const p = planSourceSync({
      ...base,
      live: [entry("CCTV5", "https://cdn.example.com/live/9.m3u8?sign=new")],
      ownedRooms: [room("r5", "CCTV5", "https://cdn.example.com/live/5.m3u8")],
      occupiedUrls: occupied,
    });
    expect(p.update).toEqual([]);
    expect(p.add).toEqual([]);
    expect(p.duplicated).toBe(1);
  });

  it("名字为空的频道按地址认", () => {
    const same = planSourceSync({
      ...base,
      live: [entry("", "http://a/123")],
      ownedRooms: [room("rn", "", "http://a/123")],
    });
    expect([same.kept, same.removeRoomIds]).toEqual([1, []]);
    const moved = planSourceSync({
      ...base,
      live: [entry("", "http://a/123")],
      ownedRooms: [room("rn", "", "http://a/456")],
    });
    expect([moved.add.length, moved.removeRoomIds]).toEqual([1, ["rn"]]);
  });
});

describe("planSourceSync：点播按地址认", () => {
  it("新的进影视库；本订阅已有、或平台上别处已有的都不重复建；源里没了的移除", () => {
    const p = planSourceSync({
      live: [],
      ownedRooms: [],
      otherTitles: [],
      vod: [entry("电影A", "http://v/a.mp4"), entry("电影B", "http://v/b.mp4"), entry("别处已有", "http://v/z.mp4")],
      ownedVod: [{ id: "v1", url: "http://v/a.mp4" }, { id: "v2", url: "http://v/gone.mp4" }],
      existingVodUrls: new Set(["http://v/z.mp4"]),
    });
    expect(p.vodAdd.map((e) => e.name)).toEqual(["电影B"]);
    expect(p.vodRemoveIds).toEqual(["v2"]);
    expect(p.duplicated).toBe(1);
  });
});

describe("planSourceSync：骤减保护", () => {
  const many = Array.from({ length: 100 }, (_, i) => room(`r${i}`, `频道${i}`, `http://a/${i}`));
  const liveOf = (rooms: OwnedRoom[]) => rooms.map((r) => entry(r.title, r.playbackUrl!));

  it("100 个里要删 80 个：超过一半且多于 20 → 这一轮不删，并写明有多少条", () => {
    const p = planSourceSync({ ...base, live: liveOf(many.slice(0, 20)), ownedRooms: many });
    expect([p.removalHeld, p.heldCount, p.removeRoomIds]).toEqual([true, 80, []]);
  });

  it("正好一半（删 50 个）不算骤减，照常移除", () => {
    const p = planSourceSync({ ...base, live: liveOf(many.slice(0, 50)), ownedRooms: many });
    expect([p.removalHeld, p.removeRoomIds.length]).toEqual([false, 50]);
  });

  it(`要删的不超过 ${MASS_REMOVAL_MIN} 个：哪怕占比很高也照常移除（小清单正常波动）`, () => {
    const few = many.slice(0, 30);
    const p = planSourceSync({ ...base, live: liveOf(few.slice(0, 10)), ownedRooms: few });
    expect([p.removalHeld, p.removeRoomIds.length]).toEqual([false, 20]);
  });

  it("源清单是空的：全部待移除 → 一样被保护拦下（调用方本来就不会拿空清单来同步）", () => {
    const p = planSourceSync({ ...base, live: [], ownedRooms: many });
    expect([p.removalHeld, p.heldCount]).toEqual([true, 100]);
  });

  it("管理员确认过（allowMassRemoval）：不再拦，照常移除", () => {
    const p = planSourceSync({ ...base, live: liveOf(many.slice(0, 20)), ownedRooms: many, allowMassRemoval: true });
    expect([p.removalHeld, p.removeRoomIds.length]).toEqual([false, 80]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 源目录自动同步（source-sync.service.ts）：用真实的临时目录跑完整流程，数据库 / 房间 / 标签 / 影视库
 * 全部换成内存里的假实现（不打真网、不落库）。覆盖：
 * - 扫描：文件连续两次扫描没变才处理；新文件登记成订阅并同步；没变的不重复同步，改了才同步
 * - 同步：新增（探活不过的不进）→ 打标签 → 绑订阅；换地址原地更新；源里没了的移除（别的订阅在用的不删）
 * - 和别的订阅重名的不建；识别不出的 / 太大的写明原因；没有管理员时不建
 * - 文件名约定：_ 开头暂停、删掉文件停止同步（内容都保留）
 * - 骤减保护与管理员「确认移除」；点播进影视库并记录来源
 */
interface SubRecord {
  id: string;
  name: string;
  subUrl: string;
  channelCount: number;
  createdBy: string;
  createdAt: number;
  autoSync: boolean;
  syncSourceFile: string | null;
  nextSyncAt: number | null;
  lastSyncAt: number | null;
  lastSyncOk: boolean | null;
  lastSyncError: string | null;
  lastSyncSummary: Record<string, unknown> | null;
}
interface RoomRecord {
  id: string;
  title: string;
  playbackUrl: string | null;
}

const world = vi.hoisted(() => {
  let idCounter = 0;
  const genId = (p: string) => `${p}${++idCounter}`;
  const state = {
    adminId: "admin1" as string | null,
    subs: [] as SubRecord[],
    rooms: [] as RoomRecord[],
    bindings: [] as Array<{ subId: string; roomId: string }>,
    otherTitles: [] as string[],
    vod: [] as Array<{ id: string; name: string; url: string; subId: string | null }>,
    tags: [] as Array<{ contentType: string; contentId: string; tagId: string }>,
    audits: [] as Array<{ action: string; actor: string; detail: Record<string, unknown> }>,
  };
  const copy = <T,>(s: T | null): T | null => (s ? { ...s } : null);

  const q = vi.fn(async () => []);
  const q1 = vi.fn(async (sql: string) => (String(sql).includes("FROM users") && state.adminId ? { id: state.adminId } : null));
  const exec = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.startsWith("UPDATE rooms SET playback_url")) {
      const room = state.rooms.find((r) => r.id === String(params[2]));
      if (room) room.playbackUrl = String(params[0]);
    }
    return { affectedRows: 1 };
  });

  const createRedirectRoom = vi.fn(async (input: { id: string; title: string; playbackUrl?: string }) => {
    state.rooms.push({ id: input.id, title: input.title, playbackUrl: input.playbackUrl ?? null });
  });
  const deleteRoomsBatch = vi.fn(async (ids: string[]) => {
    state.rooms = state.rooms.filter((r) => !ids.includes(r.id));
  });

  const writeAdminAuditLog = vi.fn(async (action: string, actor: string, detail: Record<string, unknown>) => {
    state.audits.push({ action, actor, detail });
  });

  const addContentTag = vi.fn(async (contentType: string, contentId: string, tagId: string) => {
    state.tags.push({ contentType, contentId, tagId });
  });
  const deleteContentTags = vi.fn(async (contentType: string, contentId: string) => {
    state.tags = state.tags.filter((t) => !(t.contentType === contentType && t.contentId === contentId));
  });

  const store = {
    async createTvboxSub(input: {
      id: string;
      name: string;
      subUrl: string;
      channelCount: number;
      createdBy: string;
      autoSync?: boolean;
      syncSourceFile?: string | null;
      nextSyncAt?: number | null;
    }) {
      const s: SubRecord = {
        id: input.id,
        name: input.name,
        subUrl: input.subUrl,
        channelCount: input.channelCount,
        createdBy: input.createdBy,
        createdAt: Date.now(),
        autoSync: !!input.autoSync,
        syncSourceFile: input.syncSourceFile ?? null,
        nextSyncAt: input.nextSyncAt ?? null,
        lastSyncAt: null,
        lastSyncOk: null,
        lastSyncError: null,
        lastSyncSummary: null,
      };
      state.subs.push(s);
      return { ...s };
    },
    getSubBySourceFile: async (file: string) => copy(state.subs.find((s) => s.syncSourceFile === file) ?? null),
    getTvboxSub: async (id: string) => copy(state.subs.find((s) => s.id === id) ?? null),
    listAutoSyncSubs: async () => state.subs.filter((s) => s.autoSync && s.syncSourceFile).map((s) => ({ ...s })),
    listOrphanDirSubs: async () =>
      state.subs.filter((s) => !s.autoSync && !s.syncSourceFile && s.subUrl.startsWith("dir://")).map((s) => ({ ...s })),
    listDueSyncSubs: async (now: number) =>
      state.subs
        .filter((s) => s.autoSync && s.syncSourceFile && s.nextSyncAt != null && s.nextSyncAt <= now)
        .map((s) => ({ ...s })),
    listOtherRoomTitles: async () => [...state.otherTitles],
    listSubRooms: async (subId: string) =>
      state.bindings
        .filter((b) => b.subId === subId)
        .map((b) => state.rooms.find((r) => r.id === b.roomId))
        .filter((r): r is RoomRecord => !!r)
        .map((r) => ({ id: r.id, title: r.title, playbackUrl: r.playbackUrl })),
    updateSubSyncState: async (id: string, patch: Partial<SubRecord>) => {
      const s = state.subs.find((x) => x.id === id);
      if (s) Object.assign(s, patch);
    },
    bindSubRooms: async (subId: string, roomIds: string[]) => {
      for (const roomId of roomIds) {
        if (!state.bindings.some((b) => b.subId === subId && b.roomId === roomId)) state.bindings.push({ subId, roomId });
      }
    },
    unbindSubRooms: async (subId: string, roomIds: string[]) => {
      state.bindings = state.bindings.filter((b) => !(b.subId === subId && roomIds.includes(b.roomId)));
    },
    countSubBindings: async (roomIds: string[]) => {
      const out = new Map<string, number>();
      for (const id of roomIds) {
        out.set(id, new Set(state.bindings.filter((b) => b.roomId === id).map((b) => b.subId)).size);
      }
      return out;
    },
  };

  const vod = {
    createVodSource: vi.fn(async (input: { name: string; url: string; subId?: string | null }) => {
      const row = { id: genId("vod_"), name: input.name, url: input.url, subId: input.subId ?? null };
      state.vod.push(row);
      return row;
    }),
    deleteVodSource: vi.fn(async (id: string) => {
      state.vod = state.vod.filter((v) => v.id !== id);
      return true;
    }),
    listVodBySub: async (subId: string) =>
      state.vod.filter((v) => v.subId === subId).map((v) => ({ id: v.id, name: v.name, url: v.url })),
    listExistingVodUrls: async (urls: string[]) => new Set(state.vod.map((v) => v.url).filter((u) => urls.includes(u))),
  };

  /** 探活桩：地址里带 dead 的判死 */
  const probeTxtEntries = vi.fn(async (channels: Array<{ name: string; url: string }>) => {
    const alive = channels.filter((c) => !c.url.includes("dead"));
    return { alive, dead: channels.filter((c) => c.url.includes("dead")) };
  });
  const ensureTag = vi.fn(async (name: string) => ({ id: `tag:${name}`, name }));

  return { state, genId, q, q1, exec, createRedirectRoom, deleteRoomsBatch, writeAdminAuditLog, addContentTag, deleteContentTags, store, vod, probeTxtEntries, ensureTag };
});

vi.mock("../common/mysql", () => ({ q: world.q, q1: world.q1, exec: world.exec }));
vi.mock("../common/audit", () => ({ genId: world.genId, writeAdminAuditLog: world.writeAdminAuditLog }));
vi.mock("../common/room-store", () => ({
  createRedirectRoom: world.createRedirectRoom,
  deleteRoomsBatch: world.deleteRoomsBatch,
  getRoom: vi.fn(async () => null),
  setRoomStatus: vi.fn(async () => undefined),
}));
vi.mock("../rooms/room-health.service", () => ({ probePlayable: vi.fn(async () => true), PROBE_UA: "test-ua" }));
vi.mock("../tags/tag-store", () => ({
  addContentTag: world.addContentTag,
  deleteContentTags: world.deleteContentTags,
  createTag: vi.fn(),
  getTagByName: vi.fn(),
  setContentTags: vi.fn(),
  listContentTagsBatch: vi.fn(),
  listContentIdsByTag: vi.fn(),
}));
vi.mock("../vod/vod-store", () => ({
  createVodSource: world.vod.createVodSource,
  deleteVodSource: world.vod.deleteVodSource,
  listVodBySub: world.vod.listVodBySub,
  listExistingVodUrls: world.vod.listExistingVodUrls,
}));
vi.mock("./tvbox-sub-store", () => world.store);
vi.mock("./tvbox.service", () => ({ ensureTag: world.ensureTag, TvboxService: class {} }));
vi.mock("./txt-import.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./txt-import.service")>()),
  probeTxtEntries: world.probeTxtEntries,
}));

import { config } from "../config/config";
import { SourceSyncService } from "./source-sync.service";

let dir = "";
/** 测试中途挪出源目录的文件（测「挪出去又挪回来」）；非空时收尾要删 */
let away = "";
const tickN = async (svc: SourceSyncService, n: number) => {
  for (let i = 0; i < n; i++) await svc.tick();
};
const write = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
const sub0 = () => world.state.subs[0];
const roomsOfSub0 = () => world.state.bindings.filter((b) => b.subId === sub0().id).map((b) => b.roomId);

beforeEach(() => {
  vi.clearAllMocks();
  world.state.adminId = "admin1";
  world.state.subs = [];
  world.state.rooms = [];
  world.state.bindings = [];
  world.state.otherTitles = [];
  world.state.vod = [];
  world.state.tags = [];
  world.state.audits = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dxg-sources-"));
  config.sourcesDir = dir;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (away) fs.rmSync(away, { force: true });
});

describe("源目录自动同步：扫描与登记", () => {
  it("目录不存在：状态里写明，不报错", async () => {
    config.sourcesDir = path.join(dir, "还没有这个目录");
    const svc = new SourceSyncService();
    await svc.tick();
    const st = svc.getStatus();
    expect([st.exists, st.fileCount, st.error]).toEqual([false, 0, null]);
    expect(world.state.subs).toHaveLength(0);
  });

  it("新文件：第一次扫描只记下，第二次没变才登记并同步；探活不过的不进，其余打标签、绑订阅", async () => {
    write("央视.txt", "央视频道,#genre#\nCCTV1,http://a/1.m3u8\nCCTV5,http://a/dead.m3u8\n");
    const svc = new SourceSyncService();

    await tickN(svc, 1);
    expect(world.state.subs).toHaveLength(0);
    expect(svc.getStatus().fileCount).toBe(1);

    await tickN(svc, 1);
    expect(world.state.subs).toHaveLength(1);
    expect(sub0()).toMatchObject({ name: "央视", subUrl: "dir://央视.txt", autoSync: true, syncSourceFile: "央视.txt", lastSyncOk: true, channelCount: 1 });
    const summary = sub0().lastSyncSummary as Record<string, number>;
    expect([summary.added, summary.dead, summary.format]).toEqual([1, 1, "txt"]);
    // 带分组的频道，房间名是「分组-名称」（和上传导入一致）
    expect(world.state.rooms.map((r) => [r.title, r.playbackUrl])).toEqual([["央视频道-CCTV1", "http://a/1.m3u8"]]);
    expect(roomsOfSub0()).toEqual([world.state.rooms[0].id]);
    // 自动归类：清单自带的分组「央视频道」→ 标签「电视频道」
    expect(world.state.tags).toEqual([{ contentType: "tvbox_channel", contentId: world.state.rooms[0].id, tagId: "tag:电视频道" }]);
    // 下次同步排在间隔之后
    expect(sub0().nextSyncAt!).toBeGreaterThan(Date.now() + 29 * 60_000);
    // 审计：一条成功的同步
    expect(world.state.audits).toHaveLength(1);
    expect(world.state.audits[0]).toMatchObject({ action: "tvbox.sub_sync", actor: "system", detail: { ok: true, trigger: "schedule" } });
  });

  it("文件没变：换了个进程（重启）也不会重新同步；改了内容才同步", async () => {
    write("央视.txt", "CCTV1,http://a/1.m3u8\n");
    await tickN(new SourceSyncService(), 2);
    const firstSyncAt = sub0().lastSyncAt;

    // 重启：新实例把文件重新看两眼，内容和上次同步成功时一样 → 不动
    await tickN(new SourceSyncService(), 3);
    expect(sub0().lastSyncAt).toBe(firstSyncAt);
    expect(world.createRedirectRoom).toHaveBeenCalledTimes(1);

    // 改了文件：加一条 → 下一轮同步把它建出来
    write("央视.txt", "CCTV1,http://a/1.m3u8\nCCTV5,http://a/5.m3u8\n");
    await tickN(new SourceSyncService(), 2);
    expect(world.createRedirectRoom).toHaveBeenCalledTimes(2);
    expect((sub0().lastSyncSummary as Record<string, number>).added).toBe(1);
  });

  it("说明文档、隐藏文件、图片不会被当成源", async () => {
    write("README.md", "# 说明");
    write(".hidden.txt", "A,http://a/1.m3u8");
    write("封面.png", "not really a png");
    write("央视.txt", "CCTV1,http://a/1.m3u8\n");
    await tickN(new SourceSyncService(), 2);
    expect(world.state.subs.map((s) => s.name)).toEqual(["央视"]);
  });
});

describe("源目录自动同步：和源保持一致", () => {
  /** 先同步出一个有三条频道的源，返回它的「立即同步」入口 */
  async function seeded() {
    write("央视.txt", "A,http://a/a.m3u8\nB,http://a/b.m3u8\nC,http://a/c.m3u8\n");
    const svc = new SourceSyncService();
    await tickN(svc, 2);
    expect(world.state.rooms).toHaveLength(3);
    return svc;
  }
  const roomByTitle = (title: string) => world.state.rooms.find((r) => r.title === title)!;

  it("换地址的原地更新（房间还是那一间）、源里没了的移除、新的建出来、没变的不动", async () => {
    const svc = await seeded();
    const idA = roomByTitle("A").id;
    const idC = roomByTitle("C").id;

    write("央视.txt", "A,http://a/a-v2.m3u8\nB,http://a/b.m3u8\nD,http://a/d.m3u8\n");
    // 手动触发：文件刚改，不用等目录扫描
    const summary = await svc.syncNow(sub0().id, "admin_x");

    expect([summary.added, summary.updated, summary.removed, summary.kept]).toEqual([1, 1, 1, 1]);
    expect(roomByTitle("A")).toEqual({ id: idA, title: "A", playbackUrl: "http://a/a-v2.m3u8" });
    expect(world.state.rooms.map((r) => r.title).sort()).toEqual(["A", "B", "D"]);
    expect(world.state.rooms.some((r) => r.id === idC)).toBe(false);
    // 审计里记的是点按钮的人
    expect(world.state.audits.at(-1)).toMatchObject({ actor: "admin_x", detail: { trigger: "manual" } });
  });

  it("和别的订阅重名的频道不建（记重复）", async () => {
    write("央视.txt", "A,http://a/a.m3u8\n");
    world.state.otherTitles.push("A", "b");
    await tickN(new SourceSyncService(), 2);
    const summary = sub0().lastSyncSummary as Record<string, number>;
    expect([summary.added, summary.duplicated]).toEqual([0, 1]);
    expect(world.state.rooms).toHaveLength(0);
  });

  it("移除时，还有别的订阅在用的房间留着（只解除和本订阅的绑定）", async () => {
    const svc = await seeded();
    const idC = roomByTitle("C").id;
    world.state.bindings.push({ subId: "sub_other", roomId: idC });

    write("央视.txt", "A,http://a/a.m3u8\nB,http://a/b.m3u8\n");
    await svc.syncNow(sub0().id, "admin_x");

    expect(roomsOfSub0().sort()).toEqual([roomByTitle("A").id, roomByTitle("B").id].sort());
    expect(world.state.rooms.some((r) => r.id === idC)).toBe(true);
    expect(world.state.bindings.some((b) => b.subId === "sub_other" && b.roomId === idC)).toBe(true);
  });

  it("识别不出频道：记失败原因，不动已导入的内容", async () => {
    const svc = await seeded();
    write("央视.txt", "这是一段说明文字，没有频道\n");
    await expect(svc.syncNow(sub0().id, "admin_x")).rejects.toThrow("识别不出任何频道");
    expect(sub0()).toMatchObject({ lastSyncOk: false, channelCount: 3 });
    expect(sub0().lastSyncError).toContain("识别不出任何频道");
    expect(world.state.rooms).toHaveLength(3);
    expect(world.state.audits.at(-1)).toMatchObject({ detail: { ok: false } });
  });

  it("文件超过 5MB：不读内容，订阅上写明原因；改小后自动恢复", async () => {
    write("大文件.txt", "x");
    const big = path.join(dir, "大文件.txt");
    const fd = fs.openSync(big, "w");
    fs.writeSync(fd, Buffer.alloc(5 * 1024 * 1024 + 1, 0x20));
    fs.writeSync(fd, Buffer.from("A,http://a/a.m3u8\n"));
    fs.closeSync(fd);
    await tickN(new SourceSyncService(), 2);
    expect(sub0().lastSyncError).toContain("超过 5MB 上限");

    write("大文件.txt", "A,http://a/a.m3u8\n");
    await tickN(new SourceSyncService(), 2);
    expect(sub0()).toMatchObject({ autoSync: true, lastSyncOk: true, channelCount: 1 });
  });

  it("平台还没有管理员：不建频道，写明原因", async () => {
    world.state.adminId = null;
    write("央视.txt", "A,http://a/a.m3u8\n");
    await tickN(new SourceSyncService(), 2);
    expect(world.state.rooms).toHaveLength(0);
    expect(sub0().lastSyncError).toContain("还没有管理员账号");
  });

  it("骤减保护：一次少太多不删；管理员确认后才移除", async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `频道${i},http://a/${i}.m3u8`).join("\n") + "\n";
    write("央视.txt", lines(50));
    const svc = new SourceSyncService();
    await tickN(svc, 2);
    expect(world.state.rooms).toHaveLength(50);

    write("央视.txt", lines(5));
    const held = await svc.syncNow(sub0().id, "admin_x");
    expect([held.removalHeld, held.heldCount, held.removed]).toEqual([true, 45, 0]);
    expect(world.state.rooms).toHaveLength(50);

    const forced = await svc.syncNow(sub0().id, "admin_x", true);
    expect([forced.removalHeld, forced.removed]).toEqual([false, 45]);
    expect(world.state.rooms).toHaveLength(5);
    expect(world.state.audits.at(-1)).toMatchObject({ detail: { forced: true } });
  });

  it("点播条目进影视库并记下来源；源里没了就删", async () => {
    write("电影.txt", "电影A,http://v/a.mp4\n电影B,http://v/b.mp4\n");
    const svc = new SourceSyncService();
    await tickN(svc, 2);
    expect(world.state.vod.map((v) => [v.name, v.subId === sub0().id])).toEqual([
      ["电影A", true],
      ["电影B", true],
    ]);
    // 点播的自动归类标签挂在影视条目上（vod）
    expect(world.ensureTag).toHaveBeenCalledWith("电影");

    write("电影.txt", "电影A,http://v/a.mp4\n");
    const summary = await svc.syncNow(sub0().id, "admin_x");
    expect([summary.vodAdded, summary.vodRemoved]).toEqual([0, 1]);
    expect(world.state.vod.map((v) => v.name)).toEqual(["电影A"]);
  });
});

describe("源目录自动同步：文件名约定", () => {
  it("文件名前加 _ 暂停（内容保留）；去掉 _ 恢复", async () => {
    write("央视.txt", "A,http://a/a.m3u8\n");
    await tickN(new SourceSyncService(), 2);
    const roomId = world.state.rooms[0].id;

    fs.renameSync(path.join(dir, "央视.txt"), path.join(dir, "_央视.txt"));
    const paused = new SourceSyncService();
    await tickN(paused, 2);
    expect(sub0()).toMatchObject({ autoSync: false, syncSourceFile: "央视.txt" });
    expect([paused.getStatus().pausedCount, paused.getStatus().fileCount]).toEqual([1, 0]);
    expect(world.state.rooms.some((r) => r.id === roomId)).toBe(true);

    // 暂停期间改了内容：不会自动同步
    write("_央视.txt", "A,http://a/a.m3u8\nB,http://a/b.m3u8\n");
    await tickN(new SourceSyncService(), 2);
    expect(world.state.rooms).toHaveLength(1);

    fs.renameSync(path.join(dir, "_央视.txt"), path.join(dir, "央视.txt"));
    await tickN(new SourceSyncService(), 2);
    expect(sub0().autoSync).toBe(true);
    expect(world.state.rooms).toHaveLength(2);
    expect(world.state.subs).toHaveLength(1);
  });

  it("删掉文件：停止同步，已导入的内容保留；再点「立即同步」会说明原因", async () => {
    write("央视.txt", "A,http://a/a.m3u8\n");
    const svc = new SourceSyncService();
    await tickN(svc, 2);

    fs.rmSync(path.join(dir, "央视.txt"));
    await tickN(svc, 1);
    expect(sub0()).toMatchObject({ autoSync: false, syncSourceFile: null });
    expect(world.state.rooms).toHaveLength(1);
    await expect(svc.syncNow(sub0().id, "admin_x")).rejects.toThrow("不是来自源目录");
  });

  it("挪出去又原样挪回来（内容没变）：还是原来那条订阅，接着同步", async () => {
    write("央视.txt", "A,http://a/a.m3u8\n");
    const svc = new SourceSyncService();
    await tickN(svc, 2);
    const subId = sub0().id;

    // 挪出目录（改名挪动，文件本身的大小和修改时间不变）
    away = path.join(os.tmpdir(), `dxg-sources-away-${process.pid}-${Date.now()}.txt`);
    fs.renameSync(path.join(dir, "央视.txt"), away);
    await tickN(svc, 1);
    expect(sub0()).toMatchObject({ autoSync: false, syncSourceFile: null });

    fs.renameSync(away, path.join(dir, "央视.txt"));
    away = "";
    await tickN(svc, 2);
    expect(world.state.subs).toHaveLength(1);
    expect(sub0()).toMatchObject({ id: subId, autoSync: true, syncSourceFile: "央视.txt" });
    expect(world.createRedirectRoom).toHaveBeenCalledTimes(1);
  });

  it("只改文件名：认作同一个源，订阅跟着改名、频道不动；改名时内容也变了才算新的源", async () => {
    write("央视.txt", "A,http://a/a.m3u8\n");
    const svc = new SourceSyncService();
    await tickN(svc, 2);
    const subId = sub0().id;
    const roomIdA = world.state.rooms[0].id;

    fs.renameSync(path.join(dir, "央视.txt"), path.join(dir, "中央电视台.txt"));
    await tickN(svc, 2);
    expect(world.state.subs).toHaveLength(1);
    expect(sub0()).toMatchObject({
      id: subId,
      name: "中央电视台",
      subUrl: "dir://中央电视台.txt",
      autoSync: true,
      syncSourceFile: "中央电视台.txt",
    });
    expect(world.state.rooms.map((r) => r.id)).toEqual([roomIdA]);
    expect(world.createRedirectRoom).toHaveBeenCalledTimes(1);

    // 改名的同时内容也改了：对不上号 → 新的源；旧的那条停止同步、内容保留
    fs.renameSync(path.join(dir, "中央电视台.txt"), path.join(dir, "央视频道.txt"));
    write("央视频道.txt", "A,http://a/a.m3u8\nB,http://a/b.m3u8\n");
    await tickN(svc, 2);
    // 默认排序按字符串比：「中」排在「视」前面
    expect(world.state.subs.map((s) => [s.name, s.autoSync]).sort()).toEqual([
      ["中央电视台", false],
      ["央视频道", true],
    ]);
    expect(world.state.rooms.some((r) => r.id === roomIdA)).toBe(true);
  });

  it("后台删掉了订阅：文件还留在目录里的话，下次扫描重新登记并同步（不调 forgetSource 则不会自己回来）", async () => {
    write("央视.txt", "A,http://a/a.m3u8\n");
    const svc = new SourceSyncService();
    await tickN(svc, 2);
    const oldSubId = sub0().id;

    // 后台删除订阅（删除接口做的事：订阅、绑定、它建出来的房间都没了，再让源目录忘掉这个文件）
    world.state.subs = [];
    world.state.rooms = [];
    world.state.bindings = [];
    await tickN(svc, 3);
    expect(world.state.subs).toHaveLength(0);

    svc.forgetSource("央视.txt");
    await tickN(svc, 2);
    expect(world.state.subs).toHaveLength(1);
    expect(sub0().id).not.toBe(oldSubId);
    expect([sub0().autoSync, world.state.rooms.length, world.createRedirectRoom.mock.calls.length]).toEqual([true, 1, 2]);
  });
});

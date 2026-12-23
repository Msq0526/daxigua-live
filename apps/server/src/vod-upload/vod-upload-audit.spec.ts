import { beforeEach, describe, expect, it, vi } from "vitest";

/** 视频库审计事件写入 / 查询单测（mysql 用内存 mock） */
const db = vi.hoisted(() => {
  const state = {
    count: 0,
    rows: [] as Array<Record<string, unknown>>,
    users: [] as Array<Record<string, unknown>>,
    inserted: [] as Array<{ sql: string; params: unknown[] }>,
    failInsert: false,
    userLookup: null as unknown,
    lastListParams: [] as unknown[],
  };
  const q1 = vi.fn(async (sql: string, params: unknown[] = []): Promise<unknown> => {
    const s = sql.replace(/\s+/g, " ");
    if (s.startsWith("SELECT COUNT(*) AS n FROM vod_upload_events")) return { n: state.count };
    if (s.includes("SELECT name, username FROM users WHERE id = ?")) return state.userLookup;
    void params;
    return null;
  });
  const q = vi.fn(async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const s = sql.replace(/\s+/g, " ");
    if (s.startsWith("SELECT id, upload_id")) {
      state.lastListParams = params;
      return state.rows;
    }
    if (s.includes("FROM users WHERE id IN")) return state.users;
    return [];
  });
  const exec = vi.fn(async (sql: string, params: unknown[] = []): Promise<{ affectedRows: number }> => {
    if (state.failInsert) throw new Error("db down");
    state.inserted.push({ sql, params });
    return { affectedRows: 1 };
  });
  return { state, q, q1, exec };
});
vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

import { listUploadEvents, recordUploadEvent } from "./vod-upload-audit";

beforeEach(() => {
  vi.clearAllMocks();
  db.state.count = 0;
  db.state.rows = [];
  db.state.users = [];
  db.state.inserted = [];
  db.state.failInsert = false;
  db.state.userLookup = null;
  db.state.lastListParams = [];
});

describe("审计事件写入", () => {
  it("管理员事件查 users 快照昵称 / 用户名，detail 存 JSON，记录 IP", async () => {
    db.state.userLookup = { name: "管理员甲", username: "admin_a" };
    await recordUploadEvent({
      uploadId: "vu_1234567890",
      vodId: null,
      title: "片名",
      fileName: "片名.mp4",
      action: "local_import",
      actorId: "u_admin",
      ip: "1.2.3.4",
      detail: { sourcePath: "a.mp4", deleteSource: true },
    });
    expect(db.state.inserted).toHaveLength(1);
    const p = db.state.inserted[0]!.params;
    expect(p[0]).toBe("vu_1234567890");
    expect(p[4]).toBe("local_import");
    expect(p[5]).toBe("u_admin");
    expect(p[6]).toBe("管理员甲");
    expect(p[7]).toBe("admin_a");
    expect(JSON.parse(String(p[8]))).toEqual({ sourcePath: "a.mp4", deleteSource: true });
    expect(p[9]).toBe("1.2.3.4");
    expect(typeof p[10]).toBe("number");
  });

  it("系统 / 处理器事件 actor_id 为 NULL、actor_name 为「系统」", async () => {
    await recordUploadEvent({
      uploadId: "vu_1234567890",
      title: "片名",
      fileName: "片名.mp4",
      action: "processing_ready",
      detail: { fileSize: 123 },
    });
    const p = db.state.inserted[0]!.params;
    expect(p[5]).toBeNull();
    expect(p[6]).toBe("系统");
  });

  it("写库失败不抛错（不影响主流程），测试环境不刷屏", async () => {
    db.state.failInsert = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        recordUploadEvent({ uploadId: "vu_1234567890", action: "upload_abort", actorId: "u_1" }),
      ).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("审计事件查询", () => {
  it("分页 / pageSize 上限 200；解析 detail；actor 快照为空时批量用 users 补全", async () => {
    db.state.count = 2;
    db.state.rows = [
      {
        id: "10",
        upload_id: "vu_1",
        vod_id: "vod_1",
        title: "T1",
        file_name: "a.mp4",
        action: "processing_ready",
        actor_id: null,
        actor_name: "系统",
        actor_username: "",
        detail: JSON.stringify({ filePath: "files/vu_1/video.mp4" }),
        ip: null,
        created_at: "1700000000000",
      },
      {
        id: "9",
        upload_id: "vu_2",
        vod_id: null,
        title: "T2",
        file_name: "b.mp4",
        action: "upload_delete",
        actor_id: "u2",
        actor_name: "",
        actor_username: "",
        detail: "not-json",
        ip: "1.1.1.1",
        created_at: "1699999999999",
      },
    ];
    db.state.users = [{ id: "u2", name: "乙", username: "user2" }];

    const r = await listUploadEvents({
      action: "upload_delete",
      kw: "T",
      from: "100",
      to: "200",
      page: 2,
      pageSize: 9999,
    });
    expect(r.total).toBe(2);
    expect(r.items[0]).toMatchObject({
      id: 10,
      uploadId: "vu_1",
      vodId: "vod_1",
      action: "processing_ready",
      actorId: null,
      actorName: "系统",
      detail: { filePath: "files/vu_1/video.mp4" },
      createdAt: 1700000000000,
    });
    expect(r.items[1]).toMatchObject({
      id: 9,
      uploadId: "vu_2",
      actorId: "u2",
      actorName: "乙",
      actorUsername: "user2",
      detail: "not-json",
      ip: "1.1.1.1",
      createdAt: 1699999999999,
    });
    // 列表 SQL 参数：action + kw*5 + from + to + limit(200) + offset(200)
    expect(db.state.lastListParams.slice(-2)).toEqual([200, 200]);
    expect(db.state.lastListParams).toContain(100);
    expect(db.state.lastListParams).toContain(200);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 一账号一房间（用户拍板）：rooms.service.create 前查该 user 名下 normal 房数量，
 * ≥1 拒绝「每个账号仅能创建一个直播间」；redirect 观看房不计入；超管豁免。
 * 独立 spec 文件：避免与 followingList spec 共用 db mock 互相污染。
 */
const db = vi.hoisted(() => {
  const state = {
    normalCount: 0,
  };
  const q = vi.fn(async () => []);
  const q1 = vi.fn(async (sql: string) => {
    if (String(sql).includes("COUNT(*)") && String(sql).includes("room_type")) {
      return { n: state.normalCount };
    }
    return null;
  });
  const exec = vi.fn(async () => ({ affectedRows: 1 }));
  return { state, q, q1, exec };
});

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

const streamMock = vi.hoisted(() => ({
  getProvider: vi.fn(async () => ({
    name: "selfhosted",
    createStream: vi.fn(async () => ({
      streamId: "s1",
      streamKey: "sk1",
      playbackId: "p1",
      playbackUrl: "",
    })),
  })),
}));

const adminMock = vi.hoisted(() => ({
  resolveAdmin: vi.fn(async (userId: string) =>
    userId === "admin1" ? { isSuperAdmin: true, permissions: [] } : { isSuperAdmin: false, permissions: [] },
  ),
}));

vi.mock("../stream/stream.service", () => ({ StreamService: class {} }));
vi.mock("../common/admin", () => adminMock);
vi.mock("../mix/mix.service", () => ({
  MixService: class {},
  mixPlaybackUrl: () => "",
  mixStreamKey: () => "",
}));

import { RoomsService } from "./rooms.service";
import type { StreamService } from "../stream/stream.service";

async function createAs(userId: string) {
  const svc = new RoomsService(streamMock as unknown as StreamService, {} as never, {} as never, {} as never);
  return svc.create(userId, { title: "我的直播间" });
}

describe("RoomsService.create 一账号一房间（normal 房口径，超管豁免）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.state.normalCount = 0;
    db.exec.mockResolvedValue({ affectedRows: 1 });
  });

  it("已有 1 间 normal 房：拒绝「每个账号仅能创建一个直播间」", async () => {
    db.state.normalCount = 1;
    await expect(createAs("u_1")).rejects.toMatchObject({
      code: 403,
      message: "每个账号仅能创建一个直播间",
    });
    // 未走到建流
    expect(streamMock.getProvider).not.toHaveBeenCalled();
  });

  it("无 normal 房（含只有 redirect 观看房的场景，计数为 0）：放行建满流信息", async () => {
    db.state.normalCount = 0;
    const out = await createAs("u_2");
    expect(out).toMatchObject({ title: "我的直播间", ownerId: "u_2", status: "idle" });
    expect(streamMock.getProvider).toHaveBeenCalledTimes(1);
  });

  it("超管已有 normal 房仍放行（豁免，不做 normal 房计数）", async () => {
    db.state.normalCount = 3;
    const out = await createAs("admin1");
    expect(out).toMatchObject({ ownerId: "admin1" });
    // 超管短路：不做 normal 房计数（COUNT(*) ... room_type 查询不出现）
    const countCalls = db.q1.mock.calls.filter(
      ([sql]) => String(sql).includes("COUNT(*)") && String(sql).includes("room_type"),
    );
    expect(countCalls).toHaveLength(0);
  });

  it("超管判定走 resolveAdmin（不硬编码 admin 用户名）：普通同名用户不豁免", async () => {
    db.state.normalCount = 1;
    await expect(createAs("admin")).rejects.toMatchObject({
      code: 403,
      message: "每个账号仅能创建一个直播间",
    });
  });
});

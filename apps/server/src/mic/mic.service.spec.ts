import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 连麦音视频通路单测：
 * - mic-stream 地址构造（streamKey 复用申请 id、WHEP/WHIP/HLS 派生）
 * - list() 仅给 active 麦位补流地址，pending 不暴露
 * - publishInfo：在麦 → 全量推流信息；不在麦 → NOT_FOUND（含 pending 的场景）
 * mic-store / room-store / system 全部 mock，不连真实 MySQL/Redis。
 */
const store = vi.hoisted(() => {
  const noop = vi.fn(async () => undefined);
  return {
    countActiveMic: vi.fn(async () => 0),
    createMicApplication: vi.fn(),
    findActiveMicAnywhere: vi.fn(async () => undefined),
    findActiveMicOfUser: vi.fn(async () => undefined),
    findActiveMicOfUserAnywhere: vi.fn(async () => undefined),
    getMicApplication: vi.fn(async () => undefined),
    listRoomMic: vi.fn(async () => [] as Array<Record<string, unknown>>),
    setMicStatus: noop,
    usedSeatNos: vi.fn(async () => [] as number[]),
  };
});

vi.mock("../common/mic-store", () => store);

vi.mock("../common/room-store", () => ({
  getRoom: vi.fn(async () => ({ id: "room_1", ownerId: "owner_1", status: "active" })),
}));

const system = vi.hoisted(() => ({
  getConfig: vi.fn(async () => ({
    mic_enabled: "true",
    mic_price_coins: "100",
    mic_max_seats: "3",
  })),
}));

vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig = system.getConfig;
  },
}));

// 管理员判定按真实形态 mock：resolveAdmin 对非管理员返回 { permissions: [] } 对象（不是 null），
// isAdminUser 由真实的 hasAdminAccess 推导——旧实现 `Boolean(admin)` 在这个形态下放行任何登录用户
vi.mock("../common/admin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../common/admin")>();
  const ctxOf = (userId: string) =>
    userId === "u_admin"
      ? { isSuperAdmin: false, permissions: ["rooms.*"] }
      : { isSuperAdmin: false, permissions: [] as string[] };
  return {
    ...actual,
    resolveAdmin: vi.fn(async (userId: string) => ctxOf(userId)),
    isAdminUser: vi.fn(async (userId: string) => actual.hasAdminAccess(ctxOf(userId))),
  };
});

// 连麦费退款走钱包：这里只验证权限，钱包一律桩掉
vi.mock("../common/wallet-store", () => ({ transferCoins: vi.fn(async () => undefined) }));

import { ErrorCode } from "@starlive/shared";
import { micPublishToken } from "../common/publish-token";
import type { MicApplication } from "../common/mic-store";
import { BizException } from "../common/errors";
import { MicService } from "./mic.service";
import {
  buildMicPlaybackUrl,
  buildMicWhepUrl,
  buildMicWhipUrl,
  micStreamKey,
  withMicStreamUrls,
} from "./mic-stream";

function app(over: Partial<MicApplication> = {}): MicApplication {
  return {
    id: "mic_test1",
    roomId: "room_1",
    userId: "u_1",
    userName: "user1",
    seatNo: 1,
    priceCoins: 100,
    status: "active",
    createdAt: 1,
    approvedAt: 2,
    ...over,
  };
}

describe("mic-stream 地址构造", () => {
  it("streamKey 复用 id 且保证 mic_ 前缀（防御手插数据）", () => {
    expect(micStreamKey("mic_test1")).toBe("mic_test1");
    expect(micStreamKey("test1")).toBe("mic_test1");
  });

  it("HLS 走 server 反代，WHIP/WHEP 指向 MediaMTX", () => {
    expect(buildMicPlaybackUrl("mic_test1")).toBe("/hls/mic_test1/index.m3u8");
    expect(buildMicWhipUrl("mic_test1")).toBe("http://localhost:8889/mic_test1/whip");
    expect(buildMicWhepUrl("mic_test1")).toBe("http://localhost:8889/mic_test1/whep");
  });

  it("仅 active 麦位补流地址，其余状态保持干净", () => {
    const active = withMicStreamUrls({ ...app(), ts: 3 });
    expect(active.streamKey).toBe("mic_test1");
    expect(active.playbackUrl).toBe("/hls/mic_test1/index.m3u8");
    expect(active.whepUrl).toBe("http://localhost:8889/mic_test1/whep");

    for (const status of ["pending", "ended", "rejected"] as const) {
      const other = withMicStreamUrls({ ...app(), status, ts: 3 });
      expect(other.streamKey).toBeUndefined();
      expect(other.playbackUrl).toBeUndefined();
      expect(other.whepUrl).toBeUndefined();
    }
  });
});

describe("MicService.list 流地址装配", () => {
  let svc: MicService;

  beforeEach(() => {
    vi.clearAllMocks();
    system.getConfig.mockResolvedValue({
      mic_enabled: "true",
      mic_price_coins: "100",
      mic_max_seats: "3",
    });
    svc = new MicService({ getConfig: system.getConfig } as never);
  });

  it("activeSeats 携带流地址；房主看到的 pending 不带", async () => {
    store.listRoomMic.mockResolvedValue([
      app() as unknown as MicApplication,
      app({ id: "mic_p1", status: "pending" }) as unknown as MicApplication,
    ]);
    const res = await svc.list("room_1", "owner_1");
    expect(res.activeSeats[0].streamKey).toBe("mic_test1");
    expect(res.activeSeats[0].playbackUrl).toBe("/hls/mic_test1/index.m3u8");
    expect(res.pending?.[0].streamKey).toBeUndefined();
  });
});

describe("MicService.publishInfo 推流端点", () => {
  let svc: MicService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new MicService({ getConfig: system.getConfig } as never);
  });

  it("在麦上：返回契约字段（applicationId/roomId/streamKey/whipUrl/playbackUrl）", async () => {
    store.findActiveMicOfUserAnywhere.mockResolvedValue(app() as unknown as MicApplication);
    const res = await svc.publishInfo("u_1");
    // 推流地址带申请人的推流令牌（麦位路径名对全房间公开，知道路径不等于能推）
    const expectedWhip = `http://localhost:8889/mic_test1/whip?tok=${micPublishToken("mic_test1")}`;
    expect(res).toEqual({
      applicationId: "mic_test1",
      roomId: "room_1",
      seatNo: 1,
      streamKey: "mic_test1",
      whipUrl: expectedWhip,
      whepUrl: "http://localhost:8889/mic_test1/whep",
      playbackUrl: "/hls/mic_test1/index.m3u8",
    });
    expect(micPublishToken("mic_test1")).toHaveLength(32);
  });

  it("没在麦上：NOT_FOUND『当前没有在麦上』", async () => {
    store.findActiveMicOfUserAnywhere.mockResolvedValue(undefined);
    await expect(svc.publishInfo("u_1")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      message: "当前没有在麦上",
    });
  });

  it("只有 pending（排队中还没上麦）：同样 NOT_FOUND", async () => {
    store.findActiveMicOfUserAnywhere.mockResolvedValue(
      app({ status: "pending" }) as unknown as MicApplication,
    );
    await expect(svc.publishInfo("u_1")).rejects.toBeInstanceOf(BizException);
  });
});

describe("MicService 审批权限（房主或管理员，无关用户一律 403）", () => {
  let svc: MicService;

  beforeEach(() => {
    vi.clearAllMocks();
    system.getConfig.mockResolvedValue({
      mic_enabled: "true",
      mic_price_coins: "100",
      mic_max_seats: "3",
    });
    store.getMicApplication.mockResolvedValue(app({ status: "pending" }) as unknown as MicApplication);
    store.countActiveMic.mockResolvedValue(0);
    store.listRoomMic.mockResolvedValue([]);
    svc = new MicService({ getConfig: system.getConfig } as never);
  });

  it("无关用户不能审批 / 拒绝 / 结束他人的连麦申请，也看不到房主管理面板", async () => {
    const attempts = [
      () => svc.approve("mic_test1", "u_rando"),
      () => svc.reject("mic_test1", "u_rando"),
      () => svc.end("mic_test1", "u_rando"),
      () => svc.ownerList("room_1", "u_rando"),
    ];
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    }
    expect(store.setMicStatus).not.toHaveBeenCalled();
  });

  it("房主与（非超管的）管理员都可以审批、拒绝、查看管理面板", async () => {
    await expect(svc.approve("mic_test1", "owner_1")).resolves.toMatchObject({
      application: { status: "active" },
    });
    await expect(svc.reject("mic_test1", "u_admin")).resolves.toMatchObject({ application: { status: "rejected" } });
    await expect(svc.ownerList("room_1", "u_admin")).resolves.toMatchObject({ maxSeats: 3 });
  });

  it("申请者本人仍可取消自己的申请（靠的是申请人身份，不是管理员身份）", async () => {
    store.getMicApplication.mockResolvedValue(
      app({ status: "pending", priceCoins: 0 }) as unknown as MicApplication,
    );
    await expect(svc.end("mic_test1", "u_1")).resolves.toMatchObject({ refunded: false });
  });
});

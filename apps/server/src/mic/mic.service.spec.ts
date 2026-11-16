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

import { ErrorCode } from "@starlive/shared";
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
    expect(res).toEqual({
      applicationId: "mic_test1",
      roomId: "room_1",
      seatNo: 1,
      streamKey: "mic_test1",
      whipUrl: "http://localhost:8889/mic_test1/whip",
      whepUrl: "http://localhost:8889/mic_test1/whep",
      playbackUrl: "/hls/mic_test1/index.m3u8",
    });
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

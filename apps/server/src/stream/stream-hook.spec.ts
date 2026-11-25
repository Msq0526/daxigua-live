import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * MediaMTX 鉴权回调：
 *   - 回调本身的鉴权：密钥模式（标准 Basic 认证头）/ 本机模式（回环地址 + 未经过反向代理）
 *   - 推流：房间 / 连麦 / 私密通话要令牌；服务端自管路径只收本机；其余一律拒绝
 *   - 拉流：本机放行；其它来源必须带有效播放凭据
 *   - 拒绝 = HTTP 403（MediaMTX 只看响应码；旧实现返回 200 + {allowed:false}，所有拒绝都形同虚设）
 */
const deps = vi.hoisted(() => ({
  getMicApplication: vi.fn(async () => undefined),
  getPrivateCall: vi.fn(async () => undefined),
  getExternalSource: vi.fn(async () => undefined),
  mapStreamKeyToRoomId: vi.fn(async () => null),
  setRoomStatus: vi.fn(async () => undefined),
  getRoom: vi.fn(async () => null),
  hasPerm: vi.fn(async () => false),
  authorizeStreamPath: vi.fn(async () => false),
}));
vi.mock("../common/mic-store", () => ({ getMicApplication: deps.getMicApplication }));
vi.mock("../private-call/pv-store", () => ({ getPrivateCall: deps.getPrivateCall }));
vi.mock("../external/external-store", () => ({ getExternalSource: deps.getExternalSource }));
vi.mock("../common/room-store", () => ({
  getRoom: deps.getRoom,
  mapStreamKeyToRoomId: deps.mapStreamKeyToRoomId,
  setRoomStatus: deps.setRoomStatus,
}));
vi.mock("../common/user-perms", () => ({ hasPerm: deps.hasPerm }));
vi.mock("../common/play-session", () => ({ authorizeStreamPath: deps.authorizeStreamPath }));
vi.mock("../common/redis", () => ({ redis: () => ({ hgetall: vi.fn(async () => ({})), lpush: vi.fn() }) }));
vi.mock("../common/live-session-store", () => ({ startLiveSession: vi.fn(async () => "ls_1") }));

import {
  StreamController,
  authorizePublish,
  hookCallerTrusted,
  isTrustedPusherIp,
  micPublishToken,
  pickQuery,
  pvPublishToken,
  publishTokenOf,
  roomPublishToken,
} from "./stream.controller";

const ROOM_KEY = "room_room_1_abcdef";
const MIC_ID = "mic_app1";
const PV_ID = "pv_call1";
const PVO_ID = "pvo_call1";
const LOCAL = "127.0.0.1";
const PUBLIC = "203.0.113.9";

const reqOf = (over: { remote?: string; headers?: Record<string, string> } = {}) =>
  ({
    socket: { remoteAddress: over.remote ?? LOCAL },
    headers: over.headers ?? {},
  }) as never;

const resOf = () => {
  const res: { statusCode: number; body: unknown; status(c: number): unknown; json(b: unknown): void; end(): void } =
    {} as never;
  res.statusCode = 0;
  res.status = vi.fn((c: number) => {
    res.statusCode = c;
    return res;
  });
  res.json = vi.fn((b: unknown) => {
    res.body = b;
  });
  res.end = vi.fn();
  return res;
};

const run = async (body: Record<string, unknown>, req = reqOf()) => {
  const res = resOf();
  await new StreamController().hook(req, body as never, res as never);
  return res;
};

const publish = (path: string, extra: Record<string, unknown> = {}) => ({ action: "publish", path, protocol: "rtmp", ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.STREAM_HOOK_KEY;
  deps.getRoom.mockResolvedValue({ id: "room_1", roomType: "normal", ownerId: "u_owner", title: "t", recordEnabled: false });
  deps.mapStreamKeyToRoomId.mockImplementation(async (k: string) => (k === ROOM_KEY ? "room_1" : null));
  deps.hasPerm.mockResolvedValue(true);
});

afterEach(() => {
  delete process.env.STREAM_HOOK_KEY;
});

describe("hookCallerTrusted：谁有资格调用回调", () => {
  it("未配密钥：本机回环 + 没经过反向代理 → 可信（IPv4 / IPv6 / IPv4-mapped 都算本机）", () => {
    for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect(hookCallerTrusted(reqOf({ remote: ip }), {})).toBe(true);
    }
  });

  it("未配密钥：公网地址 → 拒绝；虽是本机地址但带着反向代理的头 → 拒绝", () => {
    expect(hookCallerTrusted(reqOf({ remote: PUBLIC }), {})).toBe(false);
    expect(hookCallerTrusted(reqOf({ remote: "10.0.0.5" }), {})).toBe(false);
    for (const h of ["x-forwarded-for", "X-Real-IP", "Forwarded", "x-forwarded-proto", "x-forwarded-host"]) {
      expect(hookCallerTrusted(reqOf({ headers: { [h]: "1.2.3.4" } }), {}), h).toBe(false);
    }
  });

  it("配了密钥：必须带对的标准 Basic 认证头（用户名随意）；没有头 / 密码不对 → 拒绝", () => {
    process.env.STREAM_HOOK_KEY = "s3cret-key";
    const basic = (userpass: string) => `Basic ${Buffer.from(userpass).toString("base64")}`;
    expect(hookCallerTrusted(reqOf({ remote: PUBLIC, headers: { authorization: basic("mtx:s3cret-key") } }), {})).toBe(true);
    expect(hookCallerTrusted(reqOf({ headers: { authorization: basic("anything:s3cret-key") } }), {})).toBe(true);
    expect(hookCallerTrusted(reqOf(), {})).toBe(false);
    expect(hookCallerTrusted(reqOf({ headers: { authorization: basic("mtx:wrong") } }), {})).toBe(false);
    expect(hookCallerTrusted(reqOf({ headers: { authorization: "Bearer s3cret-key" } }), {})).toBe(false);
    expect(hookCallerTrusted(reqOf({ headers: { authorization: "Basic !!!notbase64" } }), {})).toBe(false);
  });
});

describe("hook：响应码", () => {
  it("不可信的调用方 → 403，且不做任何业务判断", async () => {
    const res = await run(publish(ROOM_KEY), reqOf({ remote: PUBLIC, headers: { "x-forwarded-for": PUBLIC } }));
    expect(res.statusCode).toBe(403);
    expect(deps.mapStreamKeyToRoomId).not.toHaveBeenCalled();
  });

  it("放行 → 200；被拒 → 403（不是 200 + allowed:false）", async () => {
    deps.getMicApplication.mockResolvedValue({ id: MIC_ID, status: "active" });
    const ok = await run(publish(MIC_ID, { ip: PUBLIC, query: `tok=${micPublishToken(MIC_ID)}` }));
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toEqual({ allowed: true });

    const bad = await run(publish(MIC_ID, { ip: PUBLIC, query: "tok=wrong" }));
    expect(bad.statusCode).toBe(403);
    expect(bad.body).toMatchObject({ allowed: false });
  });

  it("未知动作 / 内部异常 → 403（宁可拒绝，不可错放）", async () => {
    expect((await run({ action: "teardown", path: "x" })).statusCode).toBe(403);
    deps.getMicApplication.mockRejectedValueOnce(new Error("db down"));
    expect((await run(publish(MIC_ID))).statusCode).toBe(403);
  });

  it("房间路径的推流被放行后：房间置为直播中并建场次", async () => {
    const res = await run(publish(ROOM_KEY, { query: `tok=${roomPublishToken("room_1")}` }));
    expect(res.statusCode).toBe(200);
    expect(deps.setRoomStatus).toHaveBeenCalledWith("room_1", "active");
  });

  it("连麦 / 私密通话路径的推流被放行后：不碰房间状态", async () => {
    deps.getMicApplication.mockResolvedValue({ id: MIC_ID, status: "active" });
    await run(publish(MIC_ID, { query: `tok=${micPublishToken(MIC_ID)}` }));
    expect(deps.setRoomStatus).not.toHaveBeenCalled();
  });
});

describe("authorizePublish：推流规则", () => {
  it("房间：房主有开播权限 + 房间令牌 → 放行；缺任一 → 拒绝", async () => {
    const tok = roomPublishToken("room_1");
    expect(await authorizePublish(ROOM_KEY, publish(ROOM_KEY, { query: `tok=${tok}` }), PUBLIC)).toBe(true);
    expect(await authorizePublish(ROOM_KEY, publish(ROOM_KEY), PUBLIC)).toBe(false);
    expect(await authorizePublish(ROOM_KEY, publish(ROOM_KEY, { query: "tok=nope" }), PUBLIC)).toBe(false);
    deps.hasPerm.mockResolvedValue(false);
    expect(await authorizePublish(ROOM_KEY, publish(ROOM_KEY, { query: `tok=${tok}` }), PUBLIC)).toBe(false);
  });

  it("房间令牌与房间绑定：拿 A 房的令牌推不了 B 房", async () => {
    deps.mapStreamKeyToRoomId.mockImplementation(async (k: string) => (k === "room_b_key" ? "room_b" : k === ROOM_KEY ? "room_1" : null));
    expect(await authorizePublish("room_b_key", publish("room_b_key", { query: `tok=${roomPublishToken("room_1")}` }), PUBLIC)).toBe(false);
  });

  it("导入频道房（redirect）没有「主播推流」这回事 → 拒绝", async () => {
    deps.getRoom.mockResolvedValue({ id: "room_1", roomType: "redirect", ownerId: "u_importer" });
    expect(await authorizePublish(ROOM_KEY, publish(ROOM_KEY, { query: `tok=${roomPublishToken("room_1")}` }), LOCAL)).toBe(false);
  });

  it("不认识的路径（随意编的名字）→ 拒绝", async () => {
    expect(await authorizePublish("zzz_bogus", publish("zzz_bogus", { query: "tok=whatever" }), LOCAL)).toBe(false);
    expect(await authorizePublish("zzz_bogus", publish("zzz_bogus"), PUBLIC)).toBe(false);
  });

  it("连麦：申请存在且已获房主同意 + 申请人的令牌 → 放行；pending / 不存在 / 令牌不对 → 拒绝", async () => {
    deps.getMicApplication.mockResolvedValue({ id: MIC_ID, status: "active" });
    expect(await authorizePublish(MIC_ID, publish(MIC_ID, { query: `tok=${micPublishToken(MIC_ID)}` }), PUBLIC)).toBe(true);
    expect(await authorizePublish(MIC_ID, publish(MIC_ID), PUBLIC)).toBe(false);
    deps.getMicApplication.mockResolvedValue({ id: MIC_ID, status: "pending" });
    expect(await authorizePublish(MIC_ID, publish(MIC_ID, { query: `tok=${micPublishToken(MIC_ID)}` }), PUBLIC)).toBe(false);
    deps.getMicApplication.mockResolvedValue(undefined);
    expect(await authorizePublish(MIC_ID, publish(MIC_ID, { query: `tok=${micPublishToken(MIC_ID)}` }), LOCAL)).toBe(false);
  });

  it("私密通话：通话已接通 + 对应一侧的令牌 → 放行；双方令牌不通用", async () => {
    // 通话 ID 本身就带 pv_ 前缀（genId("pv_")），查库必须按完整 ID 查。
    // 让查库函数只认完整 ID：曾有 bug 把前缀剥掉再查，结果双方都推不进流，
    // 而当时这里的桩对任何 ID 都返回通话，所以没测出来。
    const byId = async (id: string) => (id === PV_ID ? { id: PV_ID, status: "active" } : undefined);
    deps.getPrivateCall.mockImplementation(byId);
    expect(await authorizePublish(PV_ID, publish(PV_ID, { query: `tok=${pvPublishToken(PV_ID)}` }), PUBLIC)).toBe(true);
    expect(deps.getPrivateCall).toHaveBeenLastCalledWith(PV_ID);
    expect(await authorizePublish(PVO_ID, publish(PVO_ID, { query: `tok=${pvPublishToken(PVO_ID)}` }), PUBLIC)).toBe(true);
    expect(deps.getPrivateCall).toHaveBeenLastCalledWith(PV_ID);
    // 发起者的令牌推不了主播那一路
    expect(await authorizePublish(PVO_ID, publish(PVO_ID, { query: `tok=${pvPublishToken(PV_ID)}` }), PUBLIC)).toBe(false);
    deps.getPrivateCall.mockImplementation(async (id: string) => (id === PV_ID ? { id: PV_ID, status: "pending" } : undefined));
    expect(await authorizePublish(PV_ID, publish(PV_ID, { query: `tok=${pvPublishToken(PV_ID)}` }), PUBLIC)).toBe(false);
    deps.getPrivateCall.mockImplementation(async () => undefined);
  });

  it("连麦查库用的就是流路径名（申请 ID 自带 mic_ 前缀）", async () => {
    deps.getMicApplication.mockImplementation(async (id: string) => (id === MIC_ID ? { id: MIC_ID, status: "active" } : undefined));
    expect(await authorizePublish(MIC_ID, publish(MIC_ID, { query: `tok=${micPublishToken(MIC_ID)}` }), PUBLIC)).toBe(true);
    expect(deps.getMicApplication).toHaveBeenLastCalledWith(MIC_ID);
    deps.getMicApplication.mockImplementation(async () => undefined);
  });

  it("服务端自管路径（ext / od / mix）：只收本机，本机也不需要令牌", async () => {
    deps.getExternalSource.mockResolvedValue({ id: "s1", roomId: "room_1" });
    for (const p of ["ext_s1", "od_room_1", "mix_room_1"]) {
      expect(await authorizePublish(p, publish(p), "127.0.0.1"), p).toBe(true);
      expect(await authorizePublish(p, publish(p), "::1"), p).toBe(true);
      expect(await authorizePublish(p, publish(p, { query: "tok=anything" }), PUBLIC), p).toBe(false);
    }
  });

  it("STREAM_TRUSTED_IPS 可以追加可信来源（如 Docker 网关）", async () => {
    process.env.STREAM_TRUSTED_IPS = "172.17.0.1, 10.0.0.3";
    expect(isTrustedPusherIp("172.17.0.1")).toBe(true);
    expect(isTrustedPusherIp("10.0.0.3")).toBe(true);
    expect(isTrustedPusherIp("10.0.0.4")).toBe(false);
    delete process.env.STREAM_TRUSTED_IPS;
  });
});

describe("hook：拉流规则", () => {
  it("本机来源（Node 反代 / 封面截帧 / 录播）→ 放行，不需要凭据", async () => {
    for (const ip of ["127.0.0.1", "::1"]) {
      for (const action of ["read", "playback"]) {
        expect((await run({ action, path: ROOM_KEY, protocol: "hls", ip })).statusCode, `${action} ${ip}`).toBe(200);
      }
    }
    expect(deps.authorizeStreamPath).not.toHaveBeenCalled();
  });

  it("其它来源：带有效播放凭据 → 放行；没有 / 无效 → 403", async () => {
    deps.authorizeStreamPath.mockResolvedValue(true);
    const ok = await run({ action: "read", path: ROOM_KEY, protocol: "webrtc", ip: PUBLIC, query: "tok=SID123" });
    expect(ok.statusCode).toBe(200);
    expect(deps.authorizeStreamPath).toHaveBeenCalledWith(ROOM_KEY, "SID123");

    deps.authorizeStreamPath.mockResolvedValue(false);
    expect((await run({ action: "read", path: ROOM_KEY, protocol: "webrtc", ip: PUBLIC, query: "tok=bad" })).statusCode).toBe(403);
    expect((await run({ action: "read", path: ROOM_KEY, protocol: "webrtc", ip: PUBLIC })).statusCode).toBe(403);
  });
});

describe("MediaMTX 请求体解析（按实测格式）", () => {
  it("query 是 URL 查询串：取 tok；兼容对象 / 数组形态", () => {
    const body = { query: "tok=abc&user=o&pass=p" } as never;
    expect(pickQuery(body, "tok")).toBe("abc");
    expect(pickQuery({ query: { tok: "abc", user: "o" } } as never, "tok")).toBe("abc");
    expect(pickQuery({ query: { tok: ["a", "b"] } } as never, "tok")).toBe("a");
    expect(pickQuery({ query: "" } as never, "tok")).toBeUndefined();
    expect(pickQuery(undefined, "tok")).toBeUndefined();
  });

  it("推流令牌的取法：优先 ?tok=，其次 RTMP 风格的 password / user", () => {
    expect(publishTokenOf({ query: "tok=T1", password: "P", user: "U" } as never)).toBe("T1");
    expect(publishTokenOf({ password: "P", user: "U" } as never)).toBe("P");
    expect(publishTokenOf({ user: "U" } as never)).toBe("U");
    expect(publishTokenOf({} as never)).toBeUndefined();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";

/**
 * 推流令牌与游客身份（都基于 HMAC，不落库）。
 */
vi.mock("../config/config", () => ({
  config: {
    jwtSecret: "unit-test-secret",
    viewerCookie: "viewer_session",
    cookieSameSite: "lax",
    cookieSecure: false,
    appBaseUrl: "",
  },
}));
const rate = vi.hoisted(() => ({ limited: false }));
vi.mock("./rate-limit", () => ({
  clientIp: () => "1.2.3.4",
  assertRateLimit: vi.fn(async () => {
    if (rate.limited) throw new Error("rate limited");
  }),
}));

import { ensureGuestId, guestIdOf, guestIdOfHandshake, signGuestId, verifyGuestId } from "./guest-identity";
import { micPublishToken, pvPublishToken, roomPublishToken, tokenMatches, withPublishToken } from "./publish-token";

beforeEach(() => {
  rate.limited = false;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("推流令牌", () => {
  it("同一用途恒定、不同用途不同；长度固定", () => {
    expect(roomPublishToken("room_1")).toBe(roomPublishToken("room_1"));
    expect(roomPublishToken("room_1")).not.toBe(roomPublishToken("room_2"));
    expect(micPublishToken("mic_a")).toBe(micPublishToken("mic_a"));
    expect(micPublishToken("mic_a")).not.toBe(pvPublishToken("mic_a"));
    expect(roomPublishToken("room_1")).toHaveLength(32);
    expect(micPublishToken("mic_a")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("tokenMatches：长度不同 / 空值 / 非字符串一律为 false", () => {
    const tok = roomPublishToken("room_1");
    expect(tokenMatches(tok, tok)).toBe(true);
    expect(tokenMatches(tok, tok.slice(0, 31))).toBe(false);
    expect(tokenMatches(tok, `${tok}0`)).toBe(false);
    expect(tokenMatches(tok, "")).toBe(false);
    expect(tokenMatches(tok, undefined)).toBe(false);
    expect(tokenMatches(tok, 123)).toBe(false);
  });

  it("withPublishToken：追加 tok（已有查询串用 &）", () => {
    expect(withPublishToken("http://x/y/whip", "T")).toBe("http://x/y/whip?tok=T");
    expect(withPublishToken("http://x/y/whip?a=1", "T")).toBe("http://x/y/whip?a=1&tok=T");
  });
});

describe("游客身份", () => {
  const reqWithCookie = (cookie: string) => ({ headers: { cookie } }) as unknown as Request;

  it("签名 → 校验 往返一致；原样 ID 没有签名 → 无效", () => {
    const signed = signGuestId("g_abc123");
    expect(signed).toContain(".");
    expect(verifyGuestId(signed)).toBe("g_abc123");
    expect(verifyGuestId("g_abc123")).toBeNull();
    expect(verifyGuestId("")).toBeNull();
    expect(verifyGuestId(undefined)).toBeNull();
  });

  it("改了 ID 或改了签名 → 无效；超长串 → 无效", () => {
    const signed = signGuestId("g_abc123");
    const [id, sig] = signed.split(".");
    expect(verifyGuestId(`g_hacked.${sig}`)).toBeNull();
    // 把签名的第一个字符换成另一个十六进制字符（确保真的变了）
    expect(verifyGuestId(`${id}.${(sig[0] === "a" ? "b" : "a")}${sig.slice(1)}`)).toBeNull();
    expect(verifyGuestId(`${id}.0000000000000000`)).toBeNull();
    expect(verifyGuestId("x".repeat(500))).toBeNull();
  });

  it("guestIdOf：从 Cookie 取（URL 编码也行）；Cookie 名不对 / 没有签名 → undefined", () => {
    const signed = signGuestId("g_abc123");
    expect(guestIdOf(reqWithCookie(`viewer_session=${encodeURIComponent(signed)}`))).toBe("g_abc123");
    expect(guestIdOf(reqWithCookie(`other=${signed}`))).toBeUndefined();
    expect(guestIdOf(reqWithCookie("viewer_session=g_unsigned"))).toBeUndefined();
    expect(guestIdOf(reqWithCookie(""))).toBeUndefined();
  });

  it("guestIdOfHandshake：WebSocket 握手里的 Cookie", () => {
    const signed = signGuestId("g_ws");
    expect(guestIdOfHandshake(`a=1; viewer_session=${signed}; b=2`)).toBe("g_ws");
    expect(guestIdOfHandshake(undefined)).toBeUndefined();
    expect(guestIdOfHandshake("viewer_session=bad")).toBeUndefined();
  });

  it("ensureGuestId：已有有效身份 → 沿用，不签新的；没有 → 新签并写 HttpOnly Cookie", async () => {
    const cookieSetter = vi.fn();
    const res = { cookie: cookieSetter } as unknown as Response;
    const existing = signGuestId("g_keep");
    expect(await ensureGuestId(reqWithCookie(`viewer_session=${existing}`), res)).toBe("g_keep");
    expect(cookieSetter).not.toHaveBeenCalled();

    const fresh = await ensureGuestId({ headers: {} } as unknown as Request, res);
    expect(fresh).toMatch(/^g_[0-9a-f-]{36}$/);
    expect(cookieSetter).toHaveBeenCalledTimes(1);
    const [name, value, opts] = cookieSetter.mock.calls[0];
    expect(name).toBe("viewer_session");
    expect(verifyGuestId(value)).toBe(fresh);
    expect(opts).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
  });

  it("ensureGuestId：伪造 / 无签名的 Cookie 不被采信，会换成新签的", async () => {
    const res = { cookie: vi.fn() } as unknown as Response;
    const id = await ensureGuestId(reqWithCookie("viewer_session=g_forged"), res);
    expect(id).not.toBe("g_forged");
    expect(res.cookie).toHaveBeenCalledTimes(1);
  });

  it("签发受限频约束：超过阈值直接报错（游客不能靠不停换身份来绕过禁言）", async () => {
    rate.limited = true;
    const res = { cookie: vi.fn() } as unknown as Response;
    await expect(ensureGuestId({ headers: {} } as unknown as Request, res)).rejects.toThrow("rate limited");
    expect(res.cookie).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  getInviteCode: vi.fn(),
  setInviteShortUrl: vi.fn(async () => {}),
  clearInviteShortUrl: vi.fn(async () => {}),
}));
vi.mock("./invite-store", () => store);

const cfg = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock("./config-store", () => ({ getBizConfig: vi.fn(async () => ({ ...cfg.value })) }));

import { resolveInviteLink } from "./invite-short";

const jsonRes = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});

describe("邀请码推广短链", () => {
  const long = "https://vip.example.com/register?invite=ABC";

  beforeEach(() => {
    vi.clearAllMocks();
    cfg.value = {
      invite_short_api_base: "http://jump:3000",
      invite_short_api_key: "k",
      invite_short_entry_domain: "entry.example.com",
    };
    vi.unstubAllGlobals();
  });

  it("已有短链且探测可达时直接复用，不重复创建", async () => {
    store.getInviteCode.mockResolvedValue({
      code: "ABC",
      shortUrl: "https://entry.example.com/s/abc",
      shortUrlId: "1",
    });
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 1, short_url: "https://entry.example.com/s/abc" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await resolveInviteLink("ABC", long);
    expect(r).toEqual({ url: "https://entry.example.com/s/abc", kind: "short" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/v1/urls/1");
    expect(store.setInviteShortUrl).not.toHaveBeenCalled();
  });

  it("旧短链失效时清掉并重新调跳跳猫创建", async () => {
    store.getInviteCode.mockResolvedValue({
      code: "ABC",
      shortUrl: "https://entry.example.com/s/old",
      shortUrlId: "1",
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ status: 404 })
      .mockResolvedValueOnce(
        jsonRes(201, { id: 9, short_code: "x", short_url: "https://entry.example.com/s/new" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const r = await resolveInviteLink("ABC", long);
    expect(r).toEqual({ url: "https://entry.example.com/s/new", kind: "short" });
    expect(store.clearInviteShortUrl).toHaveBeenCalledWith("ABC");
    expect(store.setInviteShortUrl).toHaveBeenCalledWith(
      "ABC",
      "https://entry.example.com/s/new",
      "9",
    );
    const call = fetchMock.mock.calls[1];
    expect(String(call[0])).toContain("/api/v1/urls");
    const init = call[1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer k");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      link: long,
      entry_domain: "entry.example.com",
      name: "邀请码 ABC",
    });
  });

  it("未配置或接口失败时回落长链，并带上原因", async () => {
    store.getInviteCode.mockResolvedValue({ code: "ABC", shortUrl: null, shortUrlId: null });
    cfg.value = { invite_short_api_base: "", invite_short_api_key: "", invite_short_entry_domain: "" };
    const r = await resolveInviteLink("ABC", long);
    expect(r.url).toBe(long);
    expect(r.kind).toBe("long");
    expect(r.reason).toBeTruthy();
    expect(store.setInviteShortUrl).not.toHaveBeenCalled();
  });

  it("指定 targetUrl 时短链目标用 targetUrl（导航页），失败回落仍是注册长链", async () => {
    store.getInviteCode.mockResolvedValue({ code: "ABC", shortUrl: null, shortUrlId: null });
    const fetchMock = vi.fn(async () =>
      jsonRes(201, { id: 11, short_url: "https://entry.example.com/s/nav" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const nav = "https://nav.example.com/?next=%2Fregister%3Finvite%3DABC";
    const r = await resolveInviteLink("ABC", long, { targetUrl: nav });
    expect(r).toEqual({ url: "https://entry.example.com/s/nav", kind: "short" });
    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(body.link).toBe(nav);
  });

  it("refresh=true 时忽略已有短链强制重建", async () => {
    store.getInviteCode.mockResolvedValue({
      code: "ABC",
      shortUrl: "https://entry.example.com/s/ok",
      shortUrlId: "1",
    });
    const fetchMock = vi.fn(async () =>
      jsonRes(201, { id: 10, short_url: "https://entry.example.com/s/fresh" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const r = await resolveInviteLink("ABC", long, { refresh: true });
    expect(r.kind).toBe("short");
    expect(r.url).toBe("https://entry.example.com/s/fresh");
    expect(store.setInviteShortUrl).toHaveBeenCalledWith(
      "ABC",
      "https://entry.example.com/s/fresh",
      "10",
    );
  });
});

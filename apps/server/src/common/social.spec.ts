import { describe, expect, it, vi } from "vitest";

const hget = vi.hoisted(() => vi.fn());
vi.mock("./redis", () => ({ redis: () => ({ hget }) }));

import { isUserSocialEnabled, maskNickname } from "./social";

describe("用户社交开关与昵称打码", () => {
  it("maskNickname：B 方案只保留首字，游客保留游客_前缀", () => {
    expect(maskNickname("张三丰")).toBe("张***");
    expect(maskNickname("Alice")).toBe("A***");
    expect(maskNickname("王")).toBe("王***");
    expect(maskNickname("游客_abcd")).toBe("游客_***");
    expect(maskNickname("")).toBe("***");
    expect(maskNickname(undefined)).toBe("***");
  });

  it("isUserSocialEnabled：默认关闭，只有 true/1 才打开", async () => {
    hget.mockResolvedValueOnce(null);
    expect(await isUserSocialEnabled()).toBe(false);
    hget.mockResolvedValueOnce("false");
    expect(await isUserSocialEnabled()).toBe(false);
    hget.mockResolvedValueOnce("true");
    expect(await isUserSocialEnabled()).toBe(true);
    hget.mockResolvedValueOnce("1");
    expect(await isUserSocialEnabled()).toBe(true);
  });

  it("isUserSocialEnabled：Redis 异常按关闭（fail-closed）", async () => {
    hget.mockRejectedValueOnce(new Error("redis down"));
    expect(await isUserSocialEnabled()).toBe(false);
  });
});

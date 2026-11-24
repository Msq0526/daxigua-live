import { describe, expect, it, vi } from "vitest";

/**
 * pv-store 行映射：mysql2 把 BIGINT 列返回成字符串（price_coins: "66"）。
 * 资金托管函数要求整数金额——曾因 priceCoins 是 "66" 导致退款 / 结算全部失败
 * （手写对象的 service 单测测不出来，真实链路才暴露），所以在这里把映射钉死。
 */
const db = vi.hoisted(() => ({ q1: vi.fn(), q: vi.fn(async () => []), exec: vi.fn(async () => undefined) }));
vi.mock("../common/mysql", () => db);

import { getPrivateCall } from "./pv-store";

describe("pv-store 行映射", () => {
  it("price_coins / minutes / 时间戳一律是数字；escrowed 是布尔", async () => {
    db.q1.mockResolvedValueOnce({
      id: "pv_1",
      room_id: "room_1",
      user_id: "u_caller",
      user_name: "来电者",
      minutes: "20",
      price_coins: "66",
      status: "pending",
      created_at: "1795499696502",
      approved_at: null,
      expires_at: null,
      ended_at: null,
      ended_by: null,
      escrowed: 1,
      owner_id: "u_owner",
    });
    const call = await getPrivateCall("pv_1");
    expect(call).toMatchObject({
      id: "pv_1",
      minutes: 20,
      priceCoins: 66,
      createdAt: 1795499696502,
      escrowed: true,
      ownerId: "u_owner",
    });
    expect(Number.isInteger(call?.priceCoins)).toBe(true);
    expect(Number.isInteger(call?.minutes)).toBe(true);
  });

  it("升级前的存量行（escrowed / owner_id 为空）→ escrowed=false、ownerId 不存在", async () => {
    db.q1.mockResolvedValueOnce({
      id: "pv_old",
      room_id: "room_1",
      user_id: "u_caller",
      user_name: null,
      minutes: 30,
      price_coins: 500,
      status: "pending",
      created_at: 1,
      approved_at: null,
      expires_at: null,
      ended_at: null,
      ended_by: null,
      escrowed: 0,
      owner_id: null,
    });
    const call = await getPrivateCall("pv_old");
    expect(call?.escrowed).toBe(false);
    expect(call?.ownerId).toBeUndefined();
    expect(call?.userName).toBe("");
  });

  it("记录不存在 → undefined", async () => {
    db.q1.mockResolvedValueOnce(null);
    expect(await getPrivateCall("pv_none")).toBeUndefined();
  });
});

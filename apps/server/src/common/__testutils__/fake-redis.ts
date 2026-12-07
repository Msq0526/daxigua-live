/**
 * 极简内存版 Redis，仅覆盖本仓单测所需命令。
 * 关键作用：统计"往返次数"（每个直接命令 +1，每个 pipeline exec 计 +1），
 * 用以断言批量改造后往返数不随数据量 N 线性增长。
 *
 * 支持过期时间（set EX / PX、expire）：ttl 返回剩余秒数，到期后这个键当作不存在。
 * 假装时间靠 Date.now()：测试里用 vi.setSystemTime 往后拨。
 */
export class FakeRedis {
  private hashes = new Map<string, Map<string, string>>();
  private sets = new Map<string, Set<string>>();
  private zsets = new Map<string, Map<string, number>>();
  private lists = new Map<string, string[]>();
  private strings = new Map<string, string>();
  /** 键 → 过期时间（ms 时间戳） */
  private expiresAt = new Map<string, number>();
  /** 往返计数：直接命令与每次 pipeline exec 各计一次 */
  roundTrips = 0;
  /** 把时钟往前拨多少秒（给「过期了没有」的用例用；不影响真实 Date.now） */
  private clockOffsetMs = 0;

  now(): number {
    return Date.now() + this.clockOffsetMs;
  }

  /** 测试里让时间过去 N 秒（不依赖 vi.useFakeTimers） */
  advanceSeconds(sec: number): void {
    this.clockOffsetMs += sec * 1000;
  }

  // —— 播种辅助（不计往返）——
  seedHash(key: string, obj: Record<string, string>): void {
    this.hashes.set(key, new Map(Object.entries(obj)));
    this.expiresAt.delete(key);
  }
  seedSet(key: string, members: string[]): void {
    this.sets.set(key, new Set(members));
    this.expiresAt.delete(key);
  }
  seedZset(key: string, entries: Array<[string, number]>): void {
    this.zsets.set(key, new Map(entries));
    this.expiresAt.delete(key);
  }
  /** 按列表顺序播种（索引 0 是表头，与 Redis LPUSH 后 LRANGE 0 -1 的读法一致） */
  seedList(key: string, items: string[]): void {
    this.lists.set(key, [...items]);
    this.expiresAt.delete(key);
  }

  // —— 内部：键的存活与过期 ——
  private existsRaw(key: string): boolean {
    return (
      this.hashes.has(key) ||
      this.sets.has(key) ||
      this.zsets.has(key) ||
      this.lists.has(key) ||
      this.strings.has(key)
    );
  }

  private purge(key: string): void {
    this.hashes.delete(key);
    this.sets.delete(key);
    this.zsets.delete(key);
    this.lists.delete(key);
    this.strings.delete(key);
    this.expiresAt.delete(key);
  }

  /** 这个键现在还在吗（过期的顺手清掉） */
  private alive(key: string): boolean {
    const at = this.expiresAt.get(key);
    if (at !== undefined && at <= this.now()) {
      this.purge(key);
      return false;
    }
    return this.existsRaw(key);
  }

  private setExpiry(key: string, at: number): void {
    this.expiresAt.set(key, at);
  }

  // —— 内部：各命令的实现（直接调用与 pipeline 复用）——
  private run(m: string, a: unknown[]): unknown {
    const key = String(a[0]);
    switch (m) {
      case "hgetall": {
        if (!this.alive(key)) return {};
        return Object.fromEntries(this.hashes.get(key)!);
      }
      case "hget": {
        if (!this.alive(key)) return null;
        return this.hashes.get(key)!.get(String(a[1])) ?? null;
      }
      case "hset": {
        const h = this.alive(key) ? this.hashes.get(key)! : new Map<string, string>();
        if (a[1] && typeof a[1] === "object") {
          for (const [f, v] of Object.entries(a[1] as Record<string, unknown>)) h.set(f, String(v));
        } else {
          h.set(String(a[1]), String(a[2]));
        }
        this.hashes.set(key, h);
        return 1;
      }
      case "hdel": {
        if (!this.alive(key)) return 0;
        let n = 0;
        for (const f of a.slice(1)) if (this.hashes.get(key)!.delete(String(f))) n += 1;
        return n;
      }
      case "smembers":
        return this.alive(key) ? [...this.sets.get(key)!] : [];
      case "sismember":
        return this.alive(key) && this.sets.get(key)!.has(String(a[1])) ? 1 : 0;
      case "sadd": {
        const s = this.alive(key) ? this.sets.get(key)! : new Set<string>();
        let n = 0;
        for (const mem of a.slice(1)) if (!s.has(String(mem))) { s.add(String(mem)); n += 1; }
        this.sets.set(key, s);
        return n;
      }
      case "srem": {
        if (!this.alive(key)) return 0;
        let n = 0;
        for (const mem of a.slice(1)) if (this.sets.get(key)!.delete(String(mem))) n += 1;
        return n;
      }
      case "scard":
        return this.alive(key) ? this.sets.get(key)!.size : 0;
      case "lrange": {
        if (!this.alive(key)) return [];
        const list = this.lists.get(key)!;
        const len = list.length;
        const start = Number(a[1]);
        const stop = Number(a[2]);
        const from = start < 0 ? Math.max(0, len + start) : Math.min(start, len);
        const to = stop < 0 ? len + stop : Math.min(stop, len - 1);
        return to >= from ? list.slice(from, to + 1) : [];
      }
      case "lpush": {
        const list = this.alive(key) ? this.lists.get(key)! : [];
        for (const v of a.slice(1)) list.unshift(String(v));
        this.lists.set(key, list);
        return list.length;
      }
      case "ltrim": {
        if (!this.alive(key)) return "OK";
        const list = this.lists.get(key)!;
        const len = list.length;
        const start = Number(a[1]);
        const stop = Number(a[2]);
        const from = start < 0 ? Math.max(0, len + start) : start;
        const to = stop < 0 ? len + stop : stop;
        this.lists.set(key, to >= from ? list.slice(from, to + 1) : []);
        return "OK";
      }
      case "zadd": {
        const z = this.alive(key) ? this.zsets.get(key)! : new Map<string, number>();
        z.set(String(a[2]), Number(a[1]));
        this.zsets.set(key, z);
        return 1;
      }
      case "zrem": {
        if (!this.alive(key)) return 0;
        return this.zsets.get(key)!.delete(String(a[1])) ? 1 : 0;
      }
      case "zrangebyscore": {
        // 形如 (key, min, max, "LIMIT", 0, count)
        if (!this.alive(key)) return [];
        const min = this.norm(a[1]);
        const max = this.norm(a[2]);
        let arr = [...this.zsets.get(key)!.entries()]
          .filter(([, s]) => s > min && (max === Infinity || s <= max))
          .sort((x, y) => x[1] - y[1])
          .map(([mem]) => mem);
        if (a[3] === "LIMIT") arr = arr.slice(Number(a[4]), Number(a[4]) + Number(a[5]));
        return arr;
      }
      case "zremrangebyscore": {
        if (!this.alive(key)) return 0;
        const min = this.norm(a[1]);
        const max = this.norm(a[2]);
        const z = this.zsets.get(key)!;
        let n = 0;
        for (const [mem, s] of [...z.entries()]) {
          if (s >= min && (max === Infinity || s <= max)) { z.delete(mem); n += 1; }
        }
        return n;
      }
      case "zremrangebyrank": {
        if (!this.alive(key)) return 0;
        const z = this.zsets.get(key)!;
        const sorted = [...z.entries()].sort((x, y) => x[1] - y[1] || (x[0] < y[0] ? -1 : 1));
        const len = sorted.length;
        const normIdx = (i: number) => (i < 0 ? len + i : i);
        const start = normIdx(Number(a[1]));
        const stop = normIdx(Number(a[2]));
        let n = 0;
        for (let i = start; i <= Math.min(stop, len - 1); i++) if (z.delete(sorted[i][0])) n += 1;
        return n;
      }
      case "zcount": {
        if (!this.alive(key)) return 0;
        const min = this.norm(a[1]);
        const max = this.norm(a[2]);
        return [...this.zsets.get(key)!.values()].filter((s) => s >= min && (max === Infinity || s <= max)).length;
      }
      case "zrevrange": {
        if (!this.alive(key)) return [];
        const sorted = [...this.zsets.get(key)!.entries()].sort((x, y) => y[1] - x[1]).map(([mem]) => mem);
        return sorted.slice(Number(a[1]), Number(a[2]) + 1);
      }
      case "get":
        return this.alive(key) ? this.strings.get(key)! : null;
      case "set": {
        this.strings.set(key, String(a[1]));
        // 形如 set(key, val, "EX", 秒) / set(key, val, "PX", 毫秒)；没有后两个参数 = 永不过期
        const unit = a[2];
        if (unit === "EX") this.setExpiry(key, this.now() + Number(a[3]) * 1000);
        else if (unit === "PX") this.setExpiry(key, this.now() + Number(a[3]));
        else this.expiresAt.delete(key);
        return "OK";
      }
      case "del": {
        let n = 0;
        for (const k of a) if (this.alive(String(k))) { this.purge(String(k)); n += 1; }
        return n;
      }
      case "exists":
        return a.some((k) => this.alive(String(k))) ? 1 : 0;
      case "incr": {
        const cur = this.alive(key) ? Number(this.strings.get(key) ?? "0") : 0;
        const next = cur + 1;
        this.strings.set(key, String(next));
        return next;
      }
      case "incrby": {
        const cur = this.alive(key) ? Number(this.strings.get(key) ?? "0") : 0;
        const next = cur + Number(a[1]);
        this.strings.set(key, String(next));
        return next;
      }
      case "expire": {
        if (!this.alive(key)) return 0;
        this.setExpiry(key, this.now() + Number(a[1]) * 1000);
        return 1;
      }
      case "pexpire": {
        if (!this.alive(key)) return 0;
        this.setExpiry(key, this.now() + Number(a[1]));
        return 1;
      }
      case "ttl": {
        if (!this.alive(key)) return -2;
        const at = this.expiresAt.get(key);
        return at === undefined ? -1 : Math.max(0, Math.ceil((at - this.now()) / 1000));
      }
      default:
        return null;
    }
  }

  /** 1 个键的 eval = 弹幕限流脚本（incr + 首次 expire）；
   *  3 个键的 eval = 刷屏计数脚本（10 分钟条数、1 分钟条数、10 分钟命中违禁词次数——最后一个只在 ARGV 是 "1" 时才加） */
  private runScript(script: string, numKeys: number, keysAndArgs: unknown[]): unknown {
    if (numKeys === 3) {
      const keys = keysAndArgs.slice(0, 3).map(String);
      const hit = String(keysAndArgs[3] ?? "0") === "1";
      const bump = (k: string, firstTtlSec: number): number => {
        const cur = this.alive(k) ? Number(this.strings.get(k) ?? "0") : 0;
        const next = cur + 1;
        this.strings.set(k, String(next));
        if (cur === 0) this.setExpiry(k, this.now() + firstTtlSec * 1000);
        return next;
      };
      const a = bump(keys[0], 600);
      const b = bump(keys[1], 60);
      const h = hit ? bump(keys[2], 600) : this.alive(keys[2]) ? Number(this.strings.get(keys[2]) ?? "0") : 0;
      return [a, b, h];
    }
    void script;
    // 和真脚本一致：第 1 次计数时设过期（ARGV[1] = 窗口秒数），窗口过了这个键就没了
    const key = String(keysAndArgs[0]);
    const cur = this.alive(key) ? Number(this.strings.get(key) ?? "0") + 1 : 1;
    this.strings.set(key, String(cur));
    if (cur === 1) this.setExpiry(key, this.now() + Number(keysAndArgs[1]) * 1000);
    return cur;
  }

  private norm(v: unknown): number {
    if (v === "+inf") return Infinity;
    if (v === "-inf") return -Infinity;
    // "(123" 这种「不含端点」的写法按 123 算
    return Number(String(v).replace(/^\(/, ""));
  }

  // —— 直接命令（各计一次往返）——
  private async call<T>(m: string, ...a: unknown[]): Promise<T> {
    this.roundTrips++;
    return this.run(m, a) as T;
  }
  hgetall(key: string): Promise<Record<string, string>> {
    return this.call("hgetall", key);
  }
  hget(key: string, field: string): Promise<string | null> {
    return this.call("hget", key, field);
  }
  hset(key: string, a: unknown, b?: unknown): Promise<number> {
    return this.call("hset", key, a, b);
  }
  hdel(key: string, ...fields: unknown[]): Promise<number> {
    return this.call("hdel", key, ...fields);
  }
  smembers(key: string): Promise<string[]> {
    return this.call("smembers", key);
  }
  sismember(key: string, member: string): Promise<0 | 1> {
    return this.call("sismember", key, member);
  }
  sadd(key: string, ...members: unknown[]): Promise<number> {
    return this.call("sadd", key, ...members);
  }
  srem(key: string, ...members: unknown[]): Promise<number> {
    return this.call("srem", key, ...members);
  }
  scard(key: string): Promise<number> {
    return this.call("scard", key);
  }
  lrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.call("lrange", key, start, stop);
  }
  lpush(key: string, ...values: unknown[]): Promise<number> {
    return this.call("lpush", key, ...values);
  }
  zrangebyscore(key: string, min: string | number, max: string | number, ...rest: unknown[]): Promise<string[]> {
    return this.call("zrangebyscore", key, min, max, ...rest);
  }
  zcount(key: string, min: string | number, max: string | number): Promise<number> {
    return this.call("zcount", key, min, max);
  }
  zrem(key: string, ...members: unknown[]): Promise<number> {
    return this.call("zrem", key, ...members);
  }
  zrevrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.call("zrevrange", key, start, stop);
  }
  ttlOf(key: string): number {
    return this.expiresAt.get(key) ?? -1;
  }
  get(key: string): Promise<string | null> {
    return this.call("get", key);
  }
  set(key: string, value: unknown, ...rest: unknown[]): Promise<"OK"> {
    return this.call("set", key, value, ...rest);
  }
  del(...keys: unknown[]): Promise<number> {
    return this.call("del", ...keys);
  }
  exists(...keys: unknown[]): Promise<number> {
    return this.call("exists", ...keys);
  }
  incr(key: string): Promise<number> {
    return this.call("incr", key);
  }
  incrby(key: string, n: number): Promise<number> {
    return this.call("incrby", key, n);
  }
  expire(key: string, sec: number): Promise<number> {
    return this.call("expire", key, sec);
  }
  pexpire(key: string, ms: number): Promise<number> {
    return this.call("pexpire", key, ms);
  }
  ttl(key: string): Promise<number> {
    return this.call("ttl", key);
  }
  eval(script: string, numKeys: number, ...keysAndArgs: unknown[]): Promise<unknown> {
    this.roundTrips++;
    return Promise.resolve(this.runScript(script, numKeys, keysAndArgs));
  }

  // —— pipeline：整批只计一次往返 ——
  pipeline(): FakePipeline {
    return new FakePipeline(this);
  }

  // 供 pipeline 调用（不单独计往返，由 exec 统一 +1）
  _exec(cmds: Array<{ m: string; args: unknown[] }>): Array<[Error | null, unknown]> {
    this.roundTrips++;
    return cmds.map(({ m, args }) => [null, this.run(m, args)]);
  }
}

class FakePipeline {
  private cmds: Array<{ m: string; args: unknown[] }> = [];
  constructor(private readonly r: FakeRedis) {}
  private push(m: string, args: unknown[]): this {
    this.cmds.push({ m, args });
    return this;
  }
  hgetall(...a: unknown[]): this { return this.push("hgetall", a); }
  hget(...a: unknown[]): this { return this.push("hget", a); }
  hset(...a: unknown[]): this { return this.push("hset", a); }
  hdel(...a: unknown[]): this { return this.push("hdel", a); }
  smembers(...a: unknown[]): this { return this.push("smembers", a); }
  sadd(...a: unknown[]): this { return this.push("sadd", a); }
  srem(...a: unknown[]): this { return this.push("srem", a); }
  lpush(...a: unknown[]): this { return this.push("lpush", a); }
  ltrim(...a: unknown[]): this { return this.push("ltrim", a); }
  zadd(...a: unknown[]): this { return this.push("zadd", a); }
  zrem(...a: unknown[]): this { return this.push("zrem", a); }
  zcount(...a: unknown[]): this { return this.push("zcount", a); }
  zremrangebyscore(...a: unknown[]): this { return this.push("zremrangebyscore", a); }
  zremrangebyrank(...a: unknown[]): this { return this.push("zremrangebyrank", a); }
  get(...a: unknown[]): this { return this.push("get", a); }
  set(...a: unknown[]): this { return this.push("set", a); }
  del(...a: unknown[]): this { return this.push("del", a); }
  async exec(): Promise<Array<[Error | null, unknown]>> {
    return this.r._exec(this.cmds);
  }
}

/** 复刻 common/redis.ts 的 redisPipeline：剔除错误层，仅返回值数组 */
export function makeRedisPipeline(r: FakeRedis) {
  return async <T = unknown>(fn: (p: FakePipeline) => void): Promise<T[]> => {
    const p = r.pipeline();
    fn(p);
    const result = await p.exec();
    return result.map(([err, value]) => {
      if (err) throw err;
      return value as T;
    });
  };
}

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Sha256, sha256File, sha256FileInWorker } from "./sha256";

const nodeHash = (buf: Uint8Array): string => createHash("sha256").update(buf).digest("hex");

describe("增量 SHA-256", () => {
  it("标准测试向量：空串 / abc / 各块边界长度", () => {
    expect(new Sha256().hex()).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(new Sha256().update(new TextEncoder().encode("abc")).hex()).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const long = new TextEncoder().encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq");
    expect(new Sha256().update(long).hex()).toBe(nodeHash(long));
  });

  it("任意长度、任意切分方式都与 Node crypto 一致", () => {
    for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 127, 128, 129, 1000]) {
      const data = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff);
      const expected = nodeHash(data);
      expect(new Sha256().update(data).hex()).toBe(expected);
      // 切成 7 字节一段喂进去
      const h = new Sha256();
      for (let off = 0; off < data.length; off += 7) h.update(data.subarray(off, off + 7));
      expect(h.hex()).toBe(expected);
      // hex() 可重复调用
      expect(h.hex()).toBe(expected);
    }
  });

  it("sha256File 分片读取并回报进度；中止时抛 AbortError", async () => {
    const data = Uint8Array.from({ length: 1000 }, (_, i) => (i * 13 + 5) & 0xff);
    const file = {
      size: data.length,
      slice: (start: number, end: number) => ({
        arrayBuffer: async () => data.slice(start, end).buffer,
      }),
    } as unknown as Blob;
    const progress: number[] = [];
    const got = await sha256File(file, { chunkSize: 128, onProgress: (done) => progress.push(done) });
    expect(got).toBe(nodeHash(data));
    expect(progress).toEqual([128, 256, 384, 512, 640, 768, 896, 1000]);

    const ctrl = new AbortController();
    ctrl.abort();
    await expect(sha256File(file, { chunkSize: 128, signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("sha256FileInWorker：无 Worker 环境回落主线程，结果和进度一致", async () => {
    const data = Uint8Array.from({ length: 500 }, (_, i) => (i * 7 + 3) & 0xff);
    const file = {
      size: data.length,
      slice: (start: number, end: number) => ({
        arrayBuffer: async () => data.slice(start, end).buffer,
      }),
    } as unknown as Blob;
    const progress: number[] = [];
    const got = await sha256FileInWorker(file, {
      chunkSize: 100,
      onProgress: (done) => progress.push(done),
    });
    expect(got).toBe(nodeHash(data));
    expect(progress).toEqual([100, 200, 300, 400, 500]);
  });
});

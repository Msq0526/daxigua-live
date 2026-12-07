import { describe, expect, it } from "vitest";
import { compileSensitiveWord, hasNestedQuantifier, isRegexEntry, maskSensitive } from "@starlive/shared";
import { SENSITIVE_PROBES, SENSITIVE_PROBE_BUDGET_MS, validateSensitiveWord } from "./sensitive-words";

/**
 * 敏感词：词条写法、打码（服务端和后台「试一试」共用）、后台加词前的校验。
 * 校验里的「拿到独立线程里试跑」这里用真的线程跑：只有灾难性回溯的正则才会被杀掉。
 */

describe("词条写法", () => {
  it("两头是斜线的按正则处理", () => {
    expect(isRegexEntry("/微信\\s*[0-9]{5,}/i")).toBe(true);
    expect(isRegexEntry("  /薇.*信/  ")).toBe(true);
    expect(isRegexEntry("微信")).toBe(false);
    expect(isRegexEntry("/没有结尾")).toBe(false);
    expect(isRegexEntry("")).toBe(false);
  });

  it("量词套量词的写法认得出来（这种正则匹配不上时会指数级回溯）", () => {
    for (const bad of ["(a+)+$", "(\w\d?)*", "(a*){2,}", "^(a|b+)*c", "(?:a{1,5})+"]) {
      expect(hasNestedQuantifier(bad), bad).toBe(true);
    }
    for (const fine of ["a+b+", "(a|aa)+$", "(?:ab)+", "(a+)?b", "[a-z]{2,}", "微信\\s*[0-9]{5,}", "a{2,}"]) {
      expect(hasNestedQuantifier(fine), fine).toBe(false);
    }
  });

  it("compileSensitiveWord：关键字直接通过；正则写法不对、标志不支持、量词套量词、会命中空内容的都拒绝并说明原因", () => {
    expect(compileSensitiveWord("  赌博 ")).toEqual({ ok: true, source: "赌博", regex: null, plain: "赌博" });
    expect(compileSensitiveWord("")).toEqual({ ok: false, error: "敏感词不能为空" });
    expect(compileSensitiveWord("字".repeat(121))).toMatchObject({ ok: false, error: "单条最长 120 个字符" });

    const ok = compileSensitiveWord("/微信\\s*[0-9]{5,}/i");
    expect(ok).toMatchObject({ ok: true, source: "/微信\\s*[0-9]{5,}/i", plain: "" });
    expect(ok.ok && ok.regex!.test("加微信 123456 聊")).toBe(true);

    // g 不用写（默认全部替换）；写了也不报错，只是被去掉
    expect(compileSensitiveWord("/薇\\s*信/gi")).toMatchObject({ ok: true, regex: expect.any(RegExp) });
    expect((compileSensitiveWord("/薇\\s*信/giy") as { regex: RegExp }).regex.flags).toBe("i");

    expect(compileSensitiveWord("/(/")).toMatchObject({ ok: false, error: expect.stringContaining("正则写法不对") });
    expect(compileSensitiveWord("/微信/x")).toMatchObject({ ok: false, error: expect.stringContaining("只支持 i / m / s / u") });
    expect(compileSensitiveWord("/(a+)+$/")).toMatchObject({ ok: false, error: expect.stringContaining("量词套量词") });
    expect(compileSensitiveWord("/x*/")).toMatchObject({ ok: false, error: "这个正则会命中空内容，不能用" });
    expect(compileSensitiveWord("/(x)?/")).toMatchObject({ ok: false, error: "这个正则会命中空内容，不能用" });
  });
});

describe("maskSensitive：命中的部分换成 ***，消息照发", () => {
  it("关键字：不分大小写、包含就算；每个字一颗 *，不足三个字补到三个", () => {
    expect(maskSensitive("想Gamble吗", ["gamble"])).toEqual({ text: "想******吗", hits: 1 });
    expect(maskSensitive("B站", ["b"])).toEqual({ text: "***站", hits: 1 });
    expect(maskSensitive("AB", ["ab"])).toEqual({ text: "***", hits: 1 });
    // 一条里命中几处就换几处
    expect(maskSensitive("赌博还是赌博", ["赌博"])).toEqual({ text: "***还是***", hits: 2 });
  });

  it("关键字按字面匹配，里面的正则符号不当符号用", () => {
    expect(maskSensitive("a.b axb", ["a.b"])).toEqual({ text: "*** axb", hits: 1 });
    expect(maskSensitive("C++ 和 C", ["C++", "C"])).toEqual({ text: "*** 和 ***", hits: 2 });
  });

  it("正则词条：全部替换；关键字先换，正则再在剩下的内容里找", () => {
    expect(maskSensitive("薇  信 我，加薇  信", ["/薇\\s*信/g"])).toEqual({ text: "**** 我，加****", hits: 2 });
    expect(maskSensitive("加微信123456", ["/微信\\s*[0-9]{5,}/i"])).toEqual({ text: "加********", hits: 1 }); // 命中 8 个字
    // 「加微信」已经被关键字换成 *** 了，正则不会再命中
    expect(maskSensitive("加微信123456", ["加微信", "/微信\\s*[0-9]{5,}/i"])).toEqual({ text: "***123456", hits: 1 });
  });

  it("没命中、没有词条、词条全是坏的：原样返回", () => {
    expect(maskSensitive("今天天气不错", ["赌博"])).toEqual({ text: "今天天气不错", hits: 0 });
    expect(maskSensitive("今天天气不错", [])).toEqual({ text: "今天天气不错", hits: 0 });
    expect(maskSensitive("正常发言", ["/(/", "", "/x*/"])).toEqual({ text: "正常发言", hits: 0 });
  });

  it("表情 / 生僻字按一个字算", () => {
    expect(maskSensitive("来🎲一把", ["🎲"])).toEqual({ text: "来***一把", hits: 1 });
  });
});

describe("validateSensitiveWord：后台加词前的完整校验", () => {
  it("关键字：去掉首尾空格就通过", async () => {
    expect(await validateSensitiveWord("  赌博 ")).toEqual({ ok: true, word: "赌博" });
  });

  it("正则：写得对、试跑不慢 → 通过", async () => {
    expect(await validateSensitiveWord("/微信\\s*[0-9]{5,}/i")).toEqual({ ok: true, word: "/微信\\s*[0-9]{5,}/i" });
    expect(await validateSensitiveWord("/^推广[A-Z0-9]{6,}$/i")).toEqual({ ok: true, word: "/^推广[A-Z0-9]{6,}$/i" });
    expect(SENSITIVE_PROBES.length).toBeGreaterThan(10);
  });

  it("写法不对的直接拒绝（不会去试跑）", async () => {
    expect(await validateSensitiveWord("/(/")).toMatchObject({ ok: false, error: expect.stringContaining("正则写法不对") });
    expect(await validateSensitiveWord("/(a+)+$/")).toMatchObject({ ok: false });
    expect(await validateSensitiveWord("   ")).toEqual({ ok: false, error: "敏感词不能为空" });
  });

  it(
    "静态检查看不出来、一跑就指数级回溯的正则（如 /(a|aa)+$/）：试跑的线程被杀掉，词条被拒绝",
    async () => {
      expect(SENSITIVE_PROBE_BUDGET_MS).toBe(50);
      const out = await validateSensitiveWord("/(a|aa)+$/");
      expect(out).toEqual({ ok: false, error: "这个正则试跑时卡住了（会把服务器拖死），不能用" });
    },
    15_000,
  );
});

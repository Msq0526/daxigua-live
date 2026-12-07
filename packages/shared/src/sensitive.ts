/**
 * 敏感词打码（弹幕专用）：命中的内容替换成 ***，消息照发。
 *
 * 词条两种写法：
 *   /正则/i   —— 两头是斜线的按正则处理。标志支持 i / m / s / u；不用写 g，默认全部替换。
 *   关键字     —— 其它一律按普通关键字：不分大小写、「包含」就算命中。单个汉字、单个字符、表情都可以。
 *
 * 服务端（发弹幕时打码）和后台（「试一试」实时预览）共用这一份，保证两边看到的替换结果一样。
 */

export type SensitiveCompileResult =
  | { ok: true; source: string; regex: RegExp | null; plain: string }
  | { ok: false; error: string };

const MAX_SOURCE_LEN = 120;
const ALLOWED_FLAGS = new Set(["i", "m", "s", "u"]);

/** 正则里的元字符转义（关键字按字面匹配用） */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function starFor(match: string): string {
  // 每个字换一颗 *；不足三个字的补到三个，看起来就是「***」
  return "*".repeat(Math.max(3, [...match].length));
}

/** 词条是不是正则写法（/…/标志） */
export function isRegexEntry(raw: string): boolean {
  return /^\/.+\/[a-zA-Z]*$/.test(raw.trim());
}

/**
 * 量词套着的分组里还有量词（如 (a+)+、(\w\d?)*、(a*){2,}）：
 * 这种写法一旦匹配不上，回溯次数是指数级的，一条 30 字的弹幕就能把进程卡死。后台加词时直接拒绝。
 * 只做这一条静态判断是故意的——它挡住了绝大多数「灾难性回溯」写法；
 * 剩下的（比如 (a|aa)+）由服务端另起一个线程实际试跑来把关。
 */
export function hasNestedQuantifier(source: string): boolean {
  // 栈里每一项 = 一个没闭合的分组；值 = 这个分组里面有没有出现过量词
  const stack: boolean[] = [];
  // 上一个 token 是不是可以被量词修饰的「原子」（字符、分组、字符类）
  let prevIsAtom = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\") {
      prevIsAtom = true;
      i += 1;
      continue;
    }
    if (ch === "[") {
      const end = source.indexOf("]", i + 1);
      i = end === -1 ? source.length : end;
      prevIsAtom = true;
      continue;
    }
    if (ch === "(") {
      // 分组开头：( ) (?: (?= (?! (?<= (?<!
      let j = i + 1;
      if (source[j] === "?") {
        j += 1;
        if (":=!".includes(source[j] ?? "")) j += 1;
        else if (source[j] === "<" && "=!".includes(source[j + 1] ?? "")) j += 2;
      }
      stack.push(false);
      i = j - 1;
      prevIsAtom = false;
      continue;
    }
    if (ch === ")") {
      const innerHasQuantifier = stack.pop() ?? false;
      prevIsAtom = true;
      let k = i + 1;
      let quantified = false;
      if (source[k] === "*" || source[k] === "+") {
        quantified = true;
        k += 1;
      } else if (source[k] === "{") {
        const m = /^\{\d+(,\d*)?\}/.exec(source.slice(k));
        if (m) {
          quantified = true;
          k += m[0].length;
        }
      } else if (source[k] === "?") {
        k += 1; // (…)？ 重复 0 或 1 次：不算嵌套
      }
      if (source[k] === "?" || source[k] === "+") k += 1; // 懒惰 / 占有匹配标志
      if (quantified && innerHasQuantifier) return true;
      if (quantified && stack.length) stack[stack.length - 1] = true;
      i = k - 1;
      continue;
    }
    if (prevIsAtom && (ch === "*" || ch === "+" || ch === "?")) {
      if (stack.length) stack[stack.length - 1] = true;
      continue;
    }
    if (prevIsAtom && ch === "{") {
      const m = /^\{\d+(,\d*)?\}/.exec(source.slice(i));
      if (m) {
        if (stack.length) stack[stack.length - 1] = true;
        i += m[0].length - 1;
      }
      continue;
    }
    prevIsAtom = true;
  }
  return false;
}

/** 编译一条词条：写法不对给出能看懂的原因 */
export function compileSensitiveWord(raw: string): SensitiveCompileResult {
  const source = String(raw ?? "").trim();
  if (!source) return { ok: false, error: "敏感词不能为空" };
  if (source.length > MAX_SOURCE_LEN) return { ok: false, error: `单条最长 ${MAX_SOURCE_LEN} 个字符` };
  if (!isRegexEntry(source)) return { ok: true, source, regex: null, plain: source };

  const slash = source.lastIndexOf("/");
  const body = source.slice(1, slash);
  const flagsIn = source.slice(slash + 1);
  const flags = [...new Set(flagsIn.replace(/[gy]/g, ""))].join("");
  if ([...flags].some((f) => !ALLOWED_FLAGS.has(f))) {
    return { ok: false, error: `正则标志只支持 i / m / s / u（不用写 g，默认全部替换）` };
  }
  if (hasNestedQuantifier(body)) {
    return {
      ok: false,
      error: "正则里不能有「量词套量词」的写法（如 (a+)+、(\\w+)*）：匹配不上时会指数级回溯、卡死服务器，请换一种写法",
    };
  }
  try {
    const regex = new RegExp(body, flags);
    if (regex.test("")) {
      // 能匹配空串的（如 /x*/）：会在每个字之间都插 ***
      return { ok: false, error: "这个正则会命中空内容，不能用" };
    }
    return { ok: true, source, regex, plain: "" };
  } catch (e) {
    return { ok: false, error: `正则写法不对：${(e as Error).message}` };
  }
}

/**
 * 打码：把 text 里命中的敏感词替换成 ***。写错的词条（存量脏数据）自动跳过，不影响发言。
 * hits = 一共命中了几处（自动禁言按这个计数）。
 */
export function maskSensitive(text: string, words: readonly string[]): { text: string; hits: number } {
  const plain: string[] = [];
  const regexes: RegExp[] = [];
  for (const w of words) {
    const c = compileSensitiveWord(w);
    if (!c.ok) continue;
    if (c.regex) regexes.push(c.regex);
    else if (c.plain) plain.push(c.plain);
  }
  let hits = 0;
  const stars = (m: string) => {
    hits += 1;
    return starFor(m);
  };
  let out = text;
  if (plain.length) {
    // 关键字合成一条正则（长的排前面，命中更精确），不分大小写
    plain.sort((a, b) => b.length - a.length);
    const merged = new RegExp(plain.map(escapeRe).join("|"), "giu");
    out = out.replace(merged, stars);
  }
  for (const re of regexes) {
    out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), stars);
  }
  return { text: out, hits };
}

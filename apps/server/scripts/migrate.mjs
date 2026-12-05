#!/usr/bin/env node
/**
 * 数据库迁移执行器（裸机部署与 Docker 容器启动时都会调用）。
 *
 *   node apps/server/scripts/migrate.mjs            建库 → 基线 → 把还没执行过的迁移按文件名顺序执行
 *   node apps/server/scripts/migrate.mjs --status   只查看：哪些已执行、哪些待执行
 *
 * 规则：
 *   1. 空库：先执行 db/schema.sql（基线），再执行 db/migrations/*.sql；
 *   2. 每个迁移只执行一次，执行成功后登记到 schema_migrations 表——重复跑是空操作，可以放心写进每次部署；
 *   3. 老部署（表是以前手工一条条导入的，没有登记表）：第一次运行只把「当前仓库里已有的迁移文件」登记为
 *      已执行（baseline=1，不重跑，避免旧迁移里的 ALTER 把列改回去），之后新增的迁移才会真正执行；
 *   4. 迁移文件按「;」拆成单条语句逐条执行；「已经存在」类错误（表/列/索引重复）视为已应用并继续，
 *      所以迁移文件不需要自己写幂等判断；其它错误立即中止并以非零退出码结束（容器会重启重试）。
 *
 * 连接参数与服务端 common/mysql.ts 同源：MYSQL_URL，或 MYSQL_HOST / MYSQL_PORT / MYSQL_USER /
 * MYSQL_PASSWORD / MYSQL_DATABASE；未设置的环境变量从项目根 .env 补齐。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DB_DIR = path.join(ROOT, "apps/server/db");
const MIGRATIONS_DIR = path.join(DB_DIR, "migrations");
const BASELINE = "schema.sql";
const LOCK_NAME = "daxigua_migrate";

// ── 环境变量：进程环境优先，缺失的从项目根 .env 补 ──
try {
  const envText = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
} catch {
  /* 没有 .env：完全用进程环境变量 */
}

const req = createRequire(path.join(ROOT, "apps/server/package.json"));
const mysql = req("mysql2/promise");

function parseUrl(url) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username || "root"),
    password: decodeURIComponent(u.password || ""),
    database: u.pathname.replace(/^\//, "") || "starlive",
  };
}

const fromUrl = process.env.MYSQL_URL ? parseUrl(process.env.MYSQL_URL) : null;
const dbConfig = {
  host: fromUrl?.host ?? process.env.MYSQL_HOST ?? "127.0.0.1",
  port: fromUrl?.port ?? Number(process.env.MYSQL_PORT ?? 3306),
  user: fromUrl?.user ?? process.env.MYSQL_USER ?? "root",
  password: fromUrl?.password ?? process.env.MYSQL_PASSWORD ?? "",
  database: fromUrl?.database ?? process.env.MYSQL_DATABASE ?? "starlive",
};

const log = (msg) => console.log(`[migrate] ${msg}`);

// ── SQL 拆分：按「;」切成单条语句，跳过字符串 / 注释里的分号 ──
function splitStatements(sql) {
  const out = [];
  let buf = "";
  let i = 0;
  let quote = null;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const nx = i + 1 < n ? sql[i + 1] : "";
    if (quote) {
      buf += ch;
      if (ch === "\\" && quote !== "`" && i + 1 < n) {
        buf += nx;
        i += 2;
        continue;
      }
      if (ch === quote) {
        if (nx === quote) {
          buf += nx;
          i += 2;
          continue;
        }
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "-" && nx === "-" && (i + 2 >= n || /\s/.test(sql[i + 2]))) {
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && nx === "*") {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      // /*! ... */ 是 MySQL 的可执行版本注释，要保留；普通块注释丢弃
      if (sql[i + 2] === "!") buf += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === ";") {
      const s = buf.trim();
      if (s) out.push(s);
      buf = "";
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

const checksum = (text) => createHash("sha256").update(text).digest("hex");

/** 「已经存在」类错误：说明这条语句的效果早就有了，按已应用处理 */
const ALREADY_APPLIED_ERRORS = new Set([
  1050, // Table already exists
  1060, // Duplicate column name
  1061, // Duplicate key name
  1068, // Multiple primary key defined
  1091, // Can't DROP; check that column/key exists
  1826, // Duplicate foreign key constraint name
  1845, // Foreign key constraint already exists
  3822, // Duplicate check constraint name
  3823, // Column check constraint already exists
  3943, // Constraint already exists on the table
]);
const isAlreadyAppliedError = (e) => ALREADY_APPLIED_ERRORS.has(Number(e?.errno ?? e?.code));

/** 库级的指令不在这里执行（库名以配置为准，不用文件里写死的） */
const isDatabaseLevelStatement = (s) => /^\s*(CREATE\s+DATABASE|USE)\b/i.test(s);

/** 逐条执行一个 SQL 文件；返回 { total, skipped } */
async function runSqlFile(conn, fileName, sqlText) {
  const statements = splitStatements(sqlText).filter((s) => !isDatabaseLevelStatement(s));
  let skipped = 0;
  for (let idx = 0; idx < statements.length; idx += 1) {
    const s = statements[idx];
    try {
      await conn.query(s);
    } catch (e) {
      if (isAlreadyAppliedError(e)) {
        skipped += 1;
        continue;
      }
      const snippet = s.length > 160 ? `${s.slice(0, 160)}…` : s;
      throw new Error(
        `${fileName} 第 ${idx + 1}/${statements.length} 条语句失败：${e.message}\n    ${snippet.replace(/\s+/g, " ")}`,
      );
    }
  }
  return { total: statements.length, skipped };
}

/** 连接数据库；刚启动的容器 / 重启中的 MySQL 会短暂拒绝连接，这里重试约 60 秒 */
async function connectWithRetry() {
  let lastErr;
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    try {
      const conn = await mysql.createConnection({
        ...dbConfig,
        database: undefined, // 先不选库：建库动作要在没有默认库的连接上做
        charset: "utf8mb4",
      });
      return conn;
    } catch (e) {
      lastErr = e;
      if (!["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH", "PROTOCOL_CONNECTION_LOST"].includes(e?.code)) {
        throw e;
      }
      if (attempt === 1) log(`数据库还没就绪（${e.code}），等待重试…`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw lastErr;
}

async function main() {
  const statusOnly = process.argv.includes("--status");
  if (!fs.existsSync(path.join(DB_DIR, BASELINE))) {
    throw new Error(`找不到基线文件 ${path.join(DB_DIR, BASELINE)}`);
  }

  const conn = await connectWithRetry();
  try {
    await conn.query(
      `CREATE DATABASE IF NOT EXISTS \`${dbConfig.database.replace(/`/g, "``")}\` ` +
        "DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci",
    );
    await conn.query(`USE \`${dbConfig.database.replace(/`/g, "``")}\``);

    // 同一时间只允许一个迁移执行器（容器滚动重启、手工重跑都可能撞车）
    const [[lock]] = await conn.query("SELECT GET_LOCK(?, 60) AS got", [LOCK_NAME]);
    if (lock.got !== 1) throw new Error("另一个迁移执行器正在运行（等待 60 秒仍未拿到锁）");

    await conn.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name       VARCHAR(191) NOT NULL COMMENT '迁移文件名（schema.sql 或 db/migrations/ 下的文件）',
         checksum   CHAR(64)     NOT NULL COMMENT '文件内容 sha256，用于发现被改写过的历史迁移',
         applied_at BIGINT       NOT NULL COMMENT '执行完成时间（毫秒）',
         baseline   TINYINT(1)   NOT NULL DEFAULT 0 COMMENT '1 = 老库里已手工执行过，仅登记未重跑',
         PRIMARY KEY (name)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='数据库迁移登记表'`,
    );

    const [[{ hasUsers }]] = await conn.query(
      "SELECT COUNT(*) AS hasUsers FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'users'",
    );
    const fresh = Number(hasUsers) === 0;
    const [recordedRows] = await conn.query("SELECT name, checksum, baseline, applied_at FROM schema_migrations");
    const recorded = new Map(recordedRows.map((r) => [r.name, r]));

    const migrationFiles = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true, sensitivity: "variant" }));

    if (statusOnly) {
      console.log(`数据库 ${dbConfig.database} @ ${dbConfig.host}:${dbConfig.port}：${fresh ? "空库" : `${recordedRows.length} 条登记`}`);
      const show = (name) => {
        const r = recorded.get(name);
        const file = name === BASELINE ? path.join(DB_DIR, name) : path.join(MIGRATIONS_DIR, name);
        const mark = !r ? "待执行" : r.baseline ? "已登记(老库基线)" : "已执行";
        const drift = r && fs.existsSync(file) && checksum(fs.readFileSync(file, "utf8")) !== r.checksum ? "  ⚠ 文件在登记后被改动" : "";
        console.log(`  ${mark.padEnd(14)} ${name}${drift}`);
      };
      show(BASELINE);
      for (const f of migrationFiles) show(f);
      return;
    }

    const record = async (name, text, baseline) =>
      conn.query("INSERT INTO schema_migrations (name, checksum, applied_at, baseline) VALUES (?, ?, ?, ?)", [
        name,
        checksum(text),
        Date.now(),
        baseline ? 1 : 0,
      ]);

    // ── 1. 基线 ──
    const baselineText = fs.readFileSync(path.join(DB_DIR, BASELINE), "utf8");
    if (fresh) {
      const r = await runSqlFile(conn, BASELINE, baselineText);
      await record(BASELINE, baselineText, false);
      log(`空库：已执行基线 ${BASELINE}（${r.total} 条语句${r.skipped ? `，${r.skipped} 条已存在跳过` : ""}）`);
    } else if (!recorded.has(BASELINE)) {
      await record(BASELINE, baselineText, true);
      log(`检测到已有数据库：${BASELINE} 按老库基线登记，不重跑`);
    }

    // ── 2. 迁移 ──
    // 老库（以前手工导入、没有任何迁移登记）：现有文件只登记不执行；之后新增的才会真正跑
    const legacyDb = !fresh && !migrationFiles.some((f) => recorded.has(f));
    let ran = 0;
    let adopted = 0;
    for (const f of migrationFiles) {
      const text = fs.readFileSync(path.join(MIGRATIONS_DIR, f), "utf8");
      const prev = recorded.get(f);
      if (prev) {
        if (checksum(text) !== prev.checksum) log(`⚠ ${f} 在登记之后被改动过（不会重新执行；如需重跑请删除它在 schema_migrations 里的登记）`);
        continue;
      }
      if (legacyDb) {
        await record(f, text, true);
        adopted += 1;
        continue;
      }
      const r = await runSqlFile(conn, f, text);
      await record(f, text, false);
      ran += 1;
      log(`已执行 ${f}（${r.total} 条语句${r.skipped ? `，${r.skipped} 条已存在跳过` : ""}）`);
    }
    if (adopted) log(`老库：已把现有 ${adopted} 个迁移文件登记为已执行（baseline），未重跑`);
    if (!ran && !adopted) log("没有待执行的迁移，数据库已是最新");
    log(`完成：本次执行 ${ran} 个迁移`);
  } finally {
    await conn.query(`SELECT RELEASE_LOCK(?)`, [LOCK_NAME]).catch(() => undefined);
    await conn.end().catch(() => undefined);
  }
}

main().catch((e) => {
  console.error(`[migrate] 失败：${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});

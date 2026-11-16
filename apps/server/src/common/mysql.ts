import mysql from "mysql2/promise";

/**
 * MySQL 连接池（业务库）
 * 环境变量：
 *   MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE
 *   （或直接给 MYSQL_URL=mysql://user:pass@host:3306/starlive）
 */
function parseUrl(url: string) {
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

export const mysqlConfig = {
  host: fromUrl?.host ?? process.env.MYSQL_HOST ?? "127.0.0.1",
  port: fromUrl?.port ?? Number(process.env.MYSQL_PORT ?? 3306),
  user: fromUrl?.user ?? process.env.MYSQL_USER ?? "root",
  password: fromUrl?.password ?? process.env.MYSQL_PASSWORD ?? "",
  database: fromUrl?.database ?? process.env.MYSQL_DATABASE ?? "starlive",
};

let pool: mysql.Pool | null = null;

export function db(): mysql.Pool {
  if (!pool) {
    pool = mysql.createPool({
      ...mysqlConfig,
      waitForConnections: true,
      connectionLimit: Number(process.env.MYSQL_POOL_SIZE ?? 10),
      timezone: "+08:00",
      // 金额/ID 都用字符串安全传输，避免 BIGINT 精度丢失
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
    });
  }
  return pool;
}

/** 简单查询：返回行数组 */
export async function q<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  // mysql2 的 ExecuteValues 类型过窄（unknown[] 不匹配），这里绕过重载检查
  const pool = db() as unknown as {
    query: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
  };
  const [rows] = await pool.query(sql, params);
  return rows as T[];
}

/** 取单行 */
export async function q1<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T | null> {
  const rows = await q<T>(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

/** 执行写操作：返回影响行数 / insertId */
export async function exec(
  sql: string,
  params: unknown[] = [],
): Promise<mysql.ResultSetHeader> {
  const pool = db() as unknown as {
    execute: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
  };
  const [res] = await pool.execute(sql, params);
  return res as mysql.ResultSetHeader;
}

/**
 * 事务封装：fn 内所有操作走同一连接，抛错自动回滚。
 * 用法：await tx(async (c) => { await c.execute(...) })
 */
export async function tx<T>(
  fn: (conn: mysql.PoolConnection) => Promise<T>,
): Promise<T> {
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    try {
      await conn.rollback();
    } catch {
      /* ignore */
    }
    throw e;
  } finally {
    conn.release();
  }
}

/** 健康检查用：能否连通 */
export async function pingMysql(): Promise<boolean> {
  try {
    await q("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

export async function closeMysql(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

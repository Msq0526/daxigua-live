import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError } from './errors.js';

export const DEFAULT_UPSTREAM_BASE_URL = 'http://RfBseViEKZlMAmu7ArWO.itxt002.xyz';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CALLBACK_STORE_PATH = 'data/pay-notifications.jsonl';

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length < 2) return trimmed;

  const quote = trimmed[0];
  if ((quote !== '"' && quote !== "'") || trimmed[trimmed.length - 1] !== quote) {
    return trimmed;
  }

  const inner = trimmed.slice(1, -1);
  if (quote === "'") return inner;

  return inner
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

/**
 * 读取简单的 KEY=VALUE 格式 .env 文件。
 * 空行和 # 开头的行会忽略；支持单/双引号；未加引号的值可用空白 + # 写行尾注释。
 *
 * @param {string} filePath
 * @returns {Record<string, string>}
 */
export function loadDotEnvFile(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return {};
    throw error;
  }

  const values = {};
  for (const rawLine of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;

    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;

    const key = match[1];
    let value = match[2].trim();
    const isQuoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")));

    if (!isQuoted) {
      const commentAt = value.search(/\s#/);
      if (commentAt >= 0) value = value.slice(0, commentAt).trim();
    }

    values[key] = unquote(value);
  }

  return values;
}

/**
 * 将 .env 写入 env；已经存在的环境变量优先，不会被文件覆盖。
 *
 * @param {string} filePath
 * @param {NodeJS.ProcessEnv} [env]
 */
export function applyDotEnv(filePath, env = process.env) {
  const values = loadDotEnvFile(filePath);
  for (const [key, value] of Object.entries(values)) {
    if (env[key] === undefined) env[key] = value;
  }
}

/**
 * 取第一个非空环境变量。接入大西瓜项目时全部使用 LOCALPAY_* 前缀，
 * 避免和大西瓜自己的 HOST / PORT / MERCHANT_* 等变量冲突；单独部署时仍兼容旧名字。
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} names
 */
function firstNonEmpty(env, names) {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && String(value).trim() !== '') return String(value).trim();
  }
  return '';
}

function readInteger(env, names, fallback, { min, max }, errors) {
  const list = Array.isArray(names) ? names : [names];
  const raw = firstNonEmpty(env, list);
  if (raw === '') return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    errors.push(`${list.join(' / ')} 必须是 ${min} 到 ${max} 之间的整数`);
    return fallback;
  }
  return value;
}

function isLoopbackHost(host) {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized === '0:0:0:0:0:0:0:1' ||
    normalized.startsWith('127.')
  );
}

function normalizeBaseUrl(raw, errors) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    errors.push('UPSTREAM_BASE_URL 不是合法 URL');
    return raw;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    errors.push('UPSTREAM_BASE_URL 只支持 http:// 或 https://');
  }
  if (url.search || url.hash) {
    errors.push('UPSTREAM_BASE_URL 不允许携带查询参数或锚点');
  }

  return raw.replace(/\/+$/, '');
}

function normalizeOptionalUrl(name, raw, errors) {
  if (raw === '') return '';

  let url;
  try {
    url = new URL(raw);
  } catch {
    errors.push(`${name} 不是合法 URL`);
    return raw;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    errors.push(`${name} 只支持 http:// 或 https://`);
  }
  if (url.username || url.password) {
    errors.push(`${name} 不允许包含用户名或密码`);
  }
  if (url.hash) {
    errors.push(`${name} 不允许携带锚点`);
  }

  return raw;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function buildConfig(env = process.env) {
  const errors = [];

  const rawBaseUrl =
    firstNonEmpty(env, ['LOCALPAY_UPSTREAM_BASE_URL', 'UPSTREAM_BASE_URL']) ||
    DEFAULT_UPSTREAM_BASE_URL;
  const upstreamBaseUrl = normalizeBaseUrl(rawBaseUrl, errors);

  const merchantId = firstNonEmpty(env, ['LOCALPAY_MID', 'MERCHANT_ID']);
  const merchantSecret = firstNonEmpty(env, ['LOCALPAY_SECRET', 'MERCHANT_SECRET']);
  if (merchantId === '') errors.push('缺少 MERCHANT_ID（接入大西瓜时用 LOCALPAY_MID，文档中的商户号 mid）');
  if (merchantSecret === '') {
    errors.push('缺少 MERCHANT_SECRET（接入大西瓜时用 LOCALPAY_SECRET，文档中的商户密钥）');
  }

  const host = firstNonEmpty(env, ['LOCALPAY_HOST', 'HOST']) || '127.0.0.1';
  if (host === '') errors.push('HOST 不能为空');

  const localApiKey = firstNonEmpty(env, ['LOCALPAY_API_KEY', 'LOCAL_API_KEY']);
  if (host !== '' && !isLoopbackHost(host) && localApiKey === '') {
    errors.push(
      'HOST 不是本机回环地址时必须设置 LOCAL_API_KEY（接入大西瓜时用 LOCALPAY_API_KEY），避免接口在网络上裸奔',
    );
  }

  const callbackStorePathRaw =
    firstNonEmpty(env, ['LOCALPAY_CALLBACK_STORE_PATH', 'CALLBACK_STORE_PATH']) ||
    DEFAULT_CALLBACK_STORE_PATH;
  const callbackForwardUrl = normalizeOptionalUrl(
    'CALLBACK_FORWARD_URL',
    firstNonEmpty(env, ['LOCALPAY_CALLBACK_FORWARD_URL', 'CALLBACK_FORWARD_URL']),
    errors,
  );

  const config = {
    upstreamBaseUrl,
    merchantId,
    merchantSecret,
    defaultChannelCode: firstNonEmpty(env, ['LOCALPAY_CHANNEL_CODE', 'DEFAULT_CHANNEL_CODE']),
    defaultNotifyUrl: firstNonEmpty(env, ['LOCALPAY_NOTIFY_URL', 'DEFAULT_NOTIFY_URL']),
    host,
    port: readInteger(env, ['LOCALPAY_PORT', 'PORT'], 3000, { min: 0, max: 65535 }, errors),
    timeoutMs: readInteger(
      env,
      ['LOCALPAY_TIMEOUT_MS', 'UPSTREAM_TIMEOUT_MS'],
      15000,
      { min: 50, max: 300000 },
      errors,
    ),
    localApiKey,
    callbackStorePath: path.resolve(PROJECT_ROOT, callbackStorePathRaw),
    callbackForwardUrl,
    callbackForwardTimeoutMs: readInteger(
      env,
      ['LOCALPAY_CALLBACK_FORWARD_TIMEOUT_MS', 'CALLBACK_FORWARD_TIMEOUT_MS'],
      5000,
      { min: 50, max: 60000 },
      errors,
    ),
  };

  if (errors.length > 0) {
    throw new ConfigError(errors);
  }

  return config;
}

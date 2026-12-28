import crypto from 'node:crypto';

const EXCLUDED_KEYS = new Set(['sign']);

/**
 * 按对接文档生成签名：
 * 1. 排除 sign，过滤空值；
 * 2. 参数名按 ASCII 字典序升序排序；
 * 3. 拼成 key=value&key=value；
 * 4. 末尾直接追加 &商户密钥（注意不是 &Secret=...）；
 * 5. MD5 后转大写。
 *
 * @param {Record<string, unknown>} params
 * @param {string} secret
 * @returns {string}
 */
export function signParams(params, secret) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new TypeError('商户密钥不能为空');
  }

  const pairs = Object.entries(params)
    .filter(([key]) => !EXCLUDED_KEYS.has(key))
    .filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
    .map(([key, value]) => [key, String(value)])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

  const payload = pairs.map(([key, value]) => `${key}=${value}`).join('&');
  const source = payload.length > 0 ? `${payload}&${secret}` : secret;

  return crypto.createHash('md5').update(source, 'utf8').digest('hex').toUpperCase();
}

/**
 * 校验回调或其他上游通知里的 sign。签名串中的所有字段都必须原样参与。
 *
 * @param {Record<string, unknown>} params
 * @param {string} secret
 * @returns {boolean}
 */
export function verifyParamsSign(params, secret) {
  const supplied = typeof params.sign === 'string' ? params.sign.trim().toUpperCase() : '';
  if (!/^[0-9A-F]{32}$/.test(supplied)) return false;

  const expected = signParams(params, secret);
  const left = Buffer.from(supplied, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

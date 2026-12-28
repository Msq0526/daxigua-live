import { HttpError } from './errors.js';
import { signParams } from './sign.js';

const PAY_API_PATH = '/api/services/app/Api_PayOrder';

function upstreamErrorMessage(payload) {
  if (payload && typeof payload === 'object') {
    if (typeof payload.errMsg === 'string' && payload.errMsg.trim() !== '') {
      return payload.errMsg.trim();
    }
    if (payload.error && typeof payload.error.message === 'string' && payload.error.message.trim() !== '') {
      return payload.error.message.trim();
    }
    if (typeof payload.message === 'string' && payload.message.trim() !== '') {
      return payload.message.trim();
    }
  }
  return '';
}

export class UpstreamClient {
  /**
   * @param {{
   *   baseUrl: string,
   *   merchantSecret: string,
   *   timeoutMs: number,
   *   fetchImpl?: typeof fetch,
   * }} options
   */
  constructor({ baseUrl, merchantSecret, timeoutMs, fetchImpl = globalThis.fetch }) {
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('当前 Node.js 环境不支持 fetch，请升级到 Node.js 18.17 或更高版本');
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.merchantSecret = merchantSecret;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  /**
   * @param {'CreateOrderPay' | 'QueryPayOrder' | 'QueryBalance'} action
   * @param {Record<string, string>} params 不包含 sign
   */
  async call(action, params) {
    const sign = signParams(params, this.merchantSecret);
    const signedParams = { ...params, sign };

    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(signedParams)) {
      form.append(key, String(value));
    }

    const url = `${this.baseUrl}${PAY_API_PATH}/${action}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response;
    let text;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body: form.toString(),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new HttpError(504, `上游接口超时（${this.timeoutMs}ms）`);
      }
      const cause = error && error.cause && error.cause.code ? error.cause.code : '';
      const detail = cause || (error && error.message) || '未知网络错误';
      throw new HttpError(502, `无法连接上游接口：${detail}`);
    } finally {
      clearTimeout(timer);
    }

    let payload;
    try {
      payload = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      throw new HttpError(
        502,
        `上游接口返回了非 JSON 内容（HTTP ${response.status}）`,
      );
    }

    if (!response.ok) {
      const message = upstreamErrorMessage(payload);
      throw new HttpError(
        502,
        `上游接口返回异常（HTTP ${response.status}）${message ? `：${message}` : ''}`,
      );
    }

    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new HttpError(502, '上游接口返回格式不正确：预期为 JSON 对象');
    }

    return payload;
  }
}

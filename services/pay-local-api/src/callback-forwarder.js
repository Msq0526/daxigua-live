import { HttpError } from './errors.js';

/**
 * 把已验签的回调原样转发给业务接口；业务返回 2xx 才算转发成功。
 */
export class CallbackForwarder {
  constructor({ url, timeoutMs, fetchImpl = globalThis.fetch }) {
    if (!url) throw new TypeError('回调转发地址不能为空');
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('当前 Node.js 环境不支持 fetch');
    }
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  async forward(rawBody, requestId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Request-Id': requestId,
        },
        body: rawBody,
        redirect: 'manual',
        signal: controller.signal,
      });

      try {
        if (response.body) await response.body.cancel();
      } catch {
        // 响应体取消失败不影响本次转发结果。
      }

      if (!response.ok) {
        throw new HttpError(502, `回调转发失败（业务接口返回 HTTP ${response.status}）`);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new HttpError(504, `回调转发超时（${this.timeoutMs}ms）`);
      }
      const cause = error && error.cause && error.cause.code ? error.cause.code : '';
      const detail = cause || (error && error.message) || '未知网络错误';
      throw new HttpError(502, `回调转发失败：${detail}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

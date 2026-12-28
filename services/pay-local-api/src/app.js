import http from 'node:http';
import crypto from 'node:crypto';
import { HttpError } from './errors.js';
import {
  validateBalanceRequest,
  validateCallbackRequest,
  validateCreateRequest,
  validateQueryRequest,
} from './validation.js';
import { UpstreamClient } from './upstream-client.js';
import { NotificationStore } from './notification-store.js';
import { CallbackForwarder } from './callback-forwarder.js';

const CREATE_PATH = '/api/pay/create';
const QUERY_PATH = '/api/pay/query';
const BALANCE_PATH = '/api/pay/balance';
const NOTIFY_PATH = '/api/pay/notify';
const MAX_BODY_BYTES = 64 * 1024;

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

function safeEqual(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue));
  const right = Buffer.from(String(rightValue));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function readApiKey(req) {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim() !== '') {
    return headerKey.trim();
  }

  const authorization = req.headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match) return match[1].trim();
  }
  return '';
}

function assertAuthorized(req, config) {
  if (!config.localApiKey) return;
  if (!safeEqual(readApiKey(req), config.localApiKey)) {
    throw new HttpError(401, '本地 API Key 缺失或无效');
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;

  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  for (const [key, value] of Object.entries(extraHeaders)) {
    res.setHeader(key, value);
  }
  res.end(body);
}

function sendText(res, statusCode, text) {
  if (res.writableEnded || res.destroyed) return;

  const body = String(text);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function contentTypeOf(req) {
  return String(req.headers['content-type'] || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
}

function readRawBody(req) {
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    req.resume();
    return Promise.reject(new HttpError(413, '请求体过大（最大 64 KB）'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks = [];

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(new HttpError(413, '请求体过大（最大 64 KB）'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => {
      fail(new HttpError(400, '读取请求体失败'));
    });
    req.on('aborted', () => {
      fail(new HttpError(400, '请求已中断'));
    });
  });
}

function parseRequestBody(rawBody, contentType) {
  const type = String(contentType || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();

  if (rawBody === '') {
    if (type && type !== 'application/json' && type !== 'application/x-www-form-urlencoded') {
      throw new HttpError(415, 'Content-Type 仅支持 application/json 或 application/x-www-form-urlencoded');
    }
    return {};
  }

  if (type === 'application/json') {
    let parsed;
    try {
      parsed = JSON.parse(rawBody.replace(/^\uFEFF/, ''));
    } catch {
      throw new HttpError(400, '请求体不是合法 JSON');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'JSON 请求体必须是对象');
    }
    return parsed;
  }

  if (type === 'application/x-www-form-urlencoded') {
    const values = Object.create(null);
    for (const [key, value] of new URLSearchParams(rawBody)) {
      values[key] = value;
    }
    return values;
  }

  throw new HttpError(415, 'Content-Type 仅支持 application/json 或 application/x-www-form-urlencoded');
}

function makeLogger(logger) {
  return {
    info(message) {
      if (typeof logger.info === 'function') logger.info(message);
    },
    warn(message) {
      if (typeof logger.warn === 'function') logger.warn(message);
    },
    error(message) {
      if (typeof logger.error === 'function') logger.error(message);
    },
  };
}

/**
 * @param {{
 *   config: ReturnType<import('./config.js').buildConfig>,
 *   fetchImpl?: typeof fetch,
 *   logger?: Console,
 * }} options
 */
export function createApiServer({ config, fetchImpl = globalThis.fetch, logger = console }) {
  const log = makeLogger(logger || silentLogger);
  const upstream = new UpstreamClient({
    baseUrl: config.upstreamBaseUrl,
    merchantSecret: config.merchantSecret,
    timeoutMs: config.timeoutMs,
    fetchImpl,
  });
  const notificationStore = new NotificationStore(config.callbackStorePath);
  const callbackForwarder = config.callbackForwardUrl
    ? new CallbackForwarder({
        url: config.callbackForwardUrl,
        timeoutMs: config.callbackForwardTimeoutMs,
        fetchImpl,
      })
    : null;

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    const requestId = crypto.randomUUID();
    res.setHeader('X-Request-Id', requestId);

    let responseStatus = 500;
    let logPath = '';
    let isNotifyRequest = false;
    const send = (statusCode, payload, extraHeaders) => {
      responseStatus = statusCode;
      sendJson(res, statusCode, payload, extraHeaders);
    };
    const sendPlain = (statusCode, text) => {
      responseStatus = statusCode;
      sendText(res, statusCode, text);
    };

    try {
      let url;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        throw new HttpError(400, '请求地址不合法');
      }
      const pathname = url.pathname;
      logPath = pathname;

      if (pathname === '/health' && req.method === 'GET') {
        send(200, {
          status: 0,
          errMsg: null,
          result: {
            service: 'pay-local-api',
            time: new Date().toISOString(),
          },
        });
        return;
      }

      const isCreate = pathname === CREATE_PATH;
      const isQuery = pathname === QUERY_PATH;
      const isBalance = pathname === BALANCE_PATH;
      const isNotify = pathname === NOTIFY_PATH;

      if (!isCreate && !isQuery && !isBalance && !isNotify) {
        send(404, { status: 1, errMsg: '接口不存在', result: null });
        return;
      }

      if (isNotify) isNotifyRequest = true;

      if (req.method !== 'POST') {
        send(
          405,
          { status: 1, errMsg: '该接口只支持 POST 方法', result: null },
          { Allow: 'POST' },
        );
        return;
      }

      if (!isNotify) assertAuthorized(req, config);

      const rawBody = await readRawBody(req);
      if (isNotify && contentTypeOf(req) !== 'application/json') {
        throw new HttpError(415, '回调只支持 application/json');
      }
      const input = parseRequestBody(rawBody, req.headers['content-type']);

      if (isNotify) {
        validateCallbackRequest(input, config);
        await notificationStore.append(input, requestId);
        if (callbackForwarder) {
          await callbackForwarder.forward(rawBody, requestId);
        }
        sendPlain(200, 'success');
        return;
      }

      if (isCreate) {
        const params = validateCreateRequest(input, config);
        const payload = await upstream.call('CreateOrderPay', params);
        send(200, payload);
      } else if (isQuery) {
        const params = validateQueryRequest(input, config);
        const payload = await upstream.call('QueryPayOrder', params);
        send(200, payload);
      } else {
        const params = validateBalanceRequest(input, config);
        const payload = await upstream.call('QueryBalance', params);
        send(200, payload);
      }
    } catch (error) {
      const isHttpError = error instanceof HttpError;
      const statusCode = isHttpError ? error.statusCode : 500;

      if (statusCode >= 500) {
        if (isHttpError) {
          log.warn(
            JSON.stringify({
              time: new Date().toISOString(),
              level: 'warn',
              requestId,
              method: req.method,
              path: logPath,
              message: error.message,
            }),
          );
        } else {
          log.error(
            JSON.stringify({
              time: new Date().toISOString(),
              level: 'error',
              requestId,
              method: req.method,
              path: logPath,
              message: error && error.stack ? error.stack : String(error),
            }),
          );
        }
      }

      if (isNotifyRequest) {
        sendPlain(statusCode, 'fail');
      } else if (isHttpError) {
        send(statusCode, { status: 1, errMsg: error.message, result: null });
      } else {
        send(500, { status: 1, errMsg: '本地服务内部错误', result: null });
      }
    } finally {
      log.info(
        JSON.stringify({
          time: new Date().toISOString(),
          level: 'info',
          requestId,
          method: req.method,
          path: logPath,
          status: responseStatus,
          durationMs: Date.now() - startedAt,
        }),
      );
    }
  });

  return server;
}

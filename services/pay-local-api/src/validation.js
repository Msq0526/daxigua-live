import { HttpError } from './errors.js';
import { verifyParamsSign } from './sign.js';

const CREATE_FIELDS = new Set([
  'merOrderTid',
  'money',
  'channelCode',
  'notifyUrl',
  'returnUrl',
  'clientUserPayRemark',
  'clientUserId',
  'clientUserName',
  'clientIp',
]);

const QUERY_FIELDS = new Set(['merOrderTid']);
const BALANCE_FIELDS = new Set();

const ORDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,30}$/;
const MONEY_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;

function ensurePlainObject(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, '请求体必须是 JSON 对象或表单键值对');
  }
}

function rejectUnknownFields(input, allowedFields) {
  for (const key of Object.keys(input)) {
    if (allowedFields.has(key)) continue;
    if (key === 'mid' || key === 'sign') {
      throw new HttpError(400, `商户号 mid、签名 sign 由本地服务管理，请不要传入 ${key}`);
    }
    throw new HttpError(400, `不支持的字段：${key}`);
  }
}

function readRequiredString(input, field) {
  const raw = input[field];
  if (raw === undefined || raw === null) {
    throw new HttpError(400, `缺少必填字段：${field}`);
  }
  if (typeof raw !== 'string') {
    throw new HttpError(400, `${field} 必须为字符串`);
  }

  const value = raw.trim();
  if (value === '') {
    throw new HttpError(400, `${field} 不能为空`);
  }
  return value;
}

function readOrderId(input) {
  const value = readRequiredString(input, 'merOrderTid');
  if (!ORDER_ID_PATTERN.test(value)) {
    throw new HttpError(
      400,
      'merOrderTid 长度必须为 1-30 位，只能包含字母、数字、横杠(-)和下划线(_)',
    );
  }
  return value;
}

function readMoney(input) {
  const raw = input.money;
  if (raw === undefined || raw === null) {
    throw new HttpError(400, '缺少必填字段：money');
  }

  let text;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new HttpError(400, 'money 必须是有限数字');
    text = String(raw);
  } else if (typeof raw === 'string') {
    text = raw.trim();
  } else {
    throw new HttpError(400, 'money 必须是金额字符串或数字');
  }

  if (text === '') throw new HttpError(400, 'money 不能为空');
  if (text.length > 32 || !MONEY_PATTERN.test(text)) {
    throw new HttpError(400, 'money 格式错误：单位元，最多 2 位小数，例如 100.00');
  }

  const [integerPart, decimalPart = ''] = text.split('.');
  const money = `${integerPart}.${(decimalPart + '00').slice(0, 2)}`;
  if (!/[1-9]/.test(money)) {
    throw new HttpError(400, 'money 必须大于 0');
  }
  return money;
}

function readOptionalString(input, field) {
  const raw = input[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new HttpError(400, `${field} 必须为字符串`);
  }
  const value = raw.trim();
  return value === '' ? undefined : value;
}

function readOptionalIdLike(input, field) {
  const raw = input[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new HttpError(400, `${field} 必须为字符串或数字`);
  }
  const value = String(raw).trim();
  return value === '' ? undefined : value;
}

function validateUrl(value, field, { allowQuery }) {
  if (value.length > 2048) {
    throw new HttpError(400, `${field} 长度不能超过 2048`);
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, `${field} 不是合法 URL`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, `${field} 只支持 http:// 或 https://`);
  }
  if (url.username || url.password) {
    throw new HttpError(400, `${field} 不允许包含用户名或密码`);
  }
  if (!allowQuery && (value.includes('?') || value.includes('#') || url.search || url.hash)) {
    throw new HttpError(400, `${field} 不允许携带查询参数或锚点`);
  }
  return value;
}

function readNotifyUrl(input, config) {
  const value = readOptionalString(input, 'notifyUrl') || config.defaultNotifyUrl;
  if (!value) {
    throw new HttpError(
      400,
      '缺少必填字段：notifyUrl。请在请求中传入，或配置 DEFAULT_NOTIFY_URL',
    );
  }
  return validateUrl(value, 'notifyUrl', { allowQuery: false });
}

function readReturnUrl(input) {
  const value = readOptionalString(input, 'returnUrl');
  return value === undefined ? undefined : validateUrl(value, 'returnUrl', { allowQuery: true });
}

function readChannelCode(input, config) {
  const { channelCode: raw } = input;
  let value;

  if (raw === undefined || raw === null) {
    value = config.defaultChannelCode;
  } else if (typeof raw === 'string' || typeof raw === 'number') {
    value = String(raw).trim();
  } else {
    throw new HttpError(400, 'channelCode 必须为字符串或数字');
  }

  if (!value) {
    throw new HttpError(
      400,
      '缺少必填字段：channelCode。请在请求中传入，或配置 DEFAULT_CHANNEL_CODE',
    );
  }
  if (value.length > 64) {
    throw new HttpError(400, 'channelCode 长度不能超过 64');
  }
  return value;
}

/**
 * 校验本地创建订单请求，并生成要交给上游的参数。
 * 本地请求不需要、也不允许传入 mid 和 sign。
 *
 * @param {Record<string, unknown>} input
 * @param {ReturnType<import('./config.js').buildConfig>} config
 */
export function validateCreateRequest(input, config) {
  ensurePlainObject(input);
  rejectUnknownFields(input, CREATE_FIELDS);

  const merOrderTid = readOrderId(input);
  const money = readMoney(input);
  const channelCode = readChannelCode(input, config);
  const notifyUrl = readNotifyUrl(input, config);

  const params = {
    mid: config.merchantId,
    merOrderTid,
    money,
    channelCode,
    notifyUrl,
  };

  const optionalFields = ['returnUrl', 'clientUserPayRemark', 'clientUserId', 'clientUserName', 'clientIp'];
  for (const field of optionalFields) {
    let value;
    if (field === 'returnUrl') {
      value = readReturnUrl(input);
    } else if (field === 'clientUserId' || field === 'clientUserName') {
      value = readOptionalIdLike(input, field);
    } else {
      value = readOptionalString(input, field);
    }

    if (value !== undefined) {
      if (field === 'clientIp' && value.length > 64) {
        throw new HttpError(400, 'clientIp 长度不能超过 64');
      }
      params[field] = value;
    }
  }

  return params;
}

/**
 * 校验本地查单请求，并生成要交给上游的参数。
 *
 * @param {Record<string, unknown>} input
 * @param {ReturnType<import('./config.js').buildConfig>} config
 */
export function validateQueryRequest(input, config) {
  ensurePlainObject(input);
  rejectUnknownFields(input, QUERY_FIELDS);

  return {
    mid: config.merchantId,
    merOrderTid: readOrderId(input),
  };
}

/**
 * 余额查询不需要业务字段，本地会自动补 mid 并签名。
 *
 * @param {Record<string, unknown>} input
 * @param {ReturnType<import('./config.js').buildConfig>} config
 */
export function validateBalanceRequest(input, config) {
  ensurePlainObject(input);
  rejectUnknownFields(input, BALANCE_FIELDS);

  return {
    mid: config.merchantId,
  };
}

function readCallbackStatus(input) {
  const raw = input.status;
  if (raw === undefined || raw === null || raw === '') {
    throw new HttpError(400, '回调缺少 status');
  }
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw new HttpError(400, '回调 status 必须是数字');
  }

  const status = Number(raw);
  if (!Number.isInteger(status) || status < 0 || status > 4) {
    throw new HttpError(400, '回调 status 必须为 0-4 的整数');
  }
  return status;
}

/**
 * 校验异步回调：先验证 sign，再校验必要业务字段。
 * 回调里的未知字段不拒绝，它们会原样参与验签和后续转发。
 *
 * @param {Record<string, unknown>} input
 * @param {ReturnType<import('./config.js').buildConfig>} config
 */
export function validateCallbackRequest(input, config) {
  ensurePlainObject(input);

  if (typeof input.sign !== 'string' || !/^[0-9A-Fa-f]{32}$/.test(input.sign.trim())) {
    throw new HttpError(400, '回调 sign 缺失或格式错误');
  }
  if (!verifyParamsSign(input, config.merchantSecret)) {
    throw new HttpError(400, '回调 sign 验签失败');
  }

  readOrderId(input);
  const tid = readRequiredString(input, 'tid');
  if (tid.length > 128) {
    throw new HttpError(400, '回调 tid 长度不能超过 128');
  }
  readMoney(input);
  readCallbackStatus(input);

  if (
    input.clientUserPayRemark !== undefined &&
    input.clientUserPayRemark !== null &&
    typeof input.clientUserPayRemark !== 'string'
  ) {
    throw new HttpError(400, '回调 clientUserPayRemark 必须是字符串');
  }

  return input;
}

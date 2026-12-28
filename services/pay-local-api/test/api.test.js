import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createApiServer } from '../src/app.js';
import { buildConfig, loadDotEnvFile } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { signParams } from '../src/sign.js';

function baseConfig(overrides = {}) {
  return {
    upstreamBaseUrl: 'http://127.0.0.1:1',
    merchantId: 'M_TEST',
    merchantSecret: 'test-secret',
    defaultChannelCode: 'C_TEST',
    defaultNotifyUrl: 'https://callback.example.test/notify',
    host: '127.0.0.1',
    port: 0,
    timeoutMs: 2000,
    localApiKey: '',
    callbackStorePath: path.join(os.tmpdir(), 'pay-local-api-tests', 'pay-notifications.jsonl'),
    callbackForwardUrl: '',
    callbackForwardTimeoutMs: 5000,
    ...overrides,
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function stopServer(server) {
  if (!server || !server.listening) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(() => resolve()));
}

async function startMockUpstream(responder) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    res.on('error', () => {});

    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      return;
    }

    const raw = Buffer.concat(chunks).toString('utf8');
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      raw,
      form: Object.fromEntries(new URLSearchParams(raw)),
    };
    requests.push(record);

    try {
      const outcome = (await responder(record)) || {};
      const body =
        typeof outcome.body === 'string' ? outcome.body : JSON.stringify(outcome.body ?? {});
      res.statusCode = outcome.status ?? 200;
      res.setHeader('Content-Type', outcome.contentType ?? 'application/json; charset=utf-8');
      res.end(body);
    } catch (error) {
      res.statusCode = 500;
      res.end(JSON.stringify({ errMsg: String(error) }));
    }
  });

  await listen(server);
  return {
    server,
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

async function startApi(config, { fetchImpl } = {}) {
  const logs = { info: [], warn: [], error: [] };
  const logger = {
    info(message) {
      logs.info.push(message);
    },
    warn(message) {
      logs.warn.push(message);
    },
    error(message) {
      logs.error.push(message);
    },
  };
  const server = createApiServer({ config, fetchImpl, logger });
  await listen(server);
  return {
    server,
    logs,
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function postForm(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body).toString(),
  });
}

function makeCallbackPayload(overrides = {}) {
  const fields = {
    merOrderTid: 'ORDER_NOTIFY_001',
    tid: 'PK_NOTIFY_001',
    money: '499.00',
    status: 1,
    clientUserPayRemark: '付款人备注',
    rate: '1.00',
    ratecommion: '4.99',
    ...overrides,
  };
  return {
    ...fields,
    sign: signParams(fields, 'test-secret'),
  };
}

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pay-local-api-callback-'));
  return {
    dir,
    storePath: path.join(dir, 'pay-notifications.jsonl'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('签名算法与文档样例一致', () => {
  const params = {
    channelCode: '3333',
    merOrderTid: '2310140101445119',
    mid: 'M200002',
    money: '100.00',
    notifyUrl: 'https://localhost:44311',
    sign: 'should-be-ignored',
    empty: '',
    nil: null,
    missing: undefined,
  };

  assert.equal(
    signParams(params, 'ca06ddfb84a8676887510849c2b1e829'),
    '57155BD85BE1D83A082BB2CD1621CBF5',
  );
  assert.equal(
    signParams(params, 'ca06ddfb84a8676887510849c2b1e829'),
    signParams(
      {
        channelCode: '3333',
        merOrderTid: '2310140101445119',
        mid: 'M200002',
        money: '100.00',
        notifyUrl: 'https://localhost:44311',
      },
      'ca06ddfb84a8676887510849c2b1e829',
    ),
  );
});

test('读取 .env 并校验配置', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pay-local-api-'));
  try {
    const file = path.join(dir, '.env');
    fs.writeFileSync(
      file,
      [
        '# comment',
        'MERCHANT_ID=M_TEST',
        'MERCHANT_SECRET="a#b=c"',
        'export DEFAULT_CHANNEL_CODE = 3333 # inline comment',
        'EMPTY=',
        "DEFAULT_NOTIFY_URL='https://callback.example.test/notify'",
      ].join('\n'),
      'utf8',
    );

    const values = loadDotEnvFile(file);
    assert.equal(values.MERCHANT_ID, 'M_TEST');
    assert.equal(values.MERCHANT_SECRET, 'a#b=c');
    assert.equal(values.DEFAULT_CHANNEL_CODE, '3333');
    assert.equal(values.EMPTY, '');
    assert.equal(values.DEFAULT_NOTIFY_URL, 'https://callback.example.test/notify');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const config = buildConfig({
    MERCHANT_ID: 'M_TEST',
    MERCHANT_SECRET: 'secret',
  });
  assert.equal(config.port, 3000);
  assert.equal(config.timeoutMs, 15000);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.upstreamBaseUrl, 'http://RfBseViEKZlMAmu7ArWO.itxt002.xyz');
  assert.equal(config.callbackForwardUrl, '');
  assert.equal(config.callbackForwardTimeoutMs, 5000);
  assert.ok(config.callbackStorePath.endsWith(path.join('data', 'pay-notifications.jsonl')));

  assert.throws(
    () => buildConfig({}),
    (error) =>
      error instanceof ConfigError &&
      error.errors.some((item) => item.includes('MERCHANT_ID')) &&
      error.errors.some((item) => item.includes('MERCHANT_SECRET')),
  );
  assert.throws(
    () => buildConfig({ MERCHANT_ID: 'M', MERCHANT_SECRET: 'S', PORT: 'abc' }),
    (error) => error instanceof ConfigError && error.errors.some((item) => item.includes('PORT')),
  );
  assert.throws(
    () => buildConfig({ MERCHANT_ID: 'M', MERCHANT_SECRET: 'S', HOST: '0.0.0.0' }),
    (error) =>
      error instanceof ConfigError && error.errors.some((item) => item.includes('LOCAL_API_KEY')),
  );
  assert.throws(
    () =>
      buildConfig({
        MERCHANT_ID: 'M',
        MERCHANT_SECRET: 'S',
        CALLBACK_FORWARD_URL: 'ftp://127.0.0.1/notify',
      }),
    (error) =>
      error instanceof ConfigError &&
      error.errors.some((item) => item.includes('CALLBACK_FORWARD_URL')),
  );

  const exposedConfig = buildConfig({
    MERCHANT_ID: 'M',
    MERCHANT_SECRET: 'S',
    HOST: '0.0.0.0',
    LOCAL_API_KEY: 'change-me',
    CALLBACK_FORWARD_URL: 'http://127.0.0.1:8081/pay/notify',
    CALLBACK_FORWARD_TIMEOUT_MS: '3000',
    CALLBACK_STORE_PATH: 'runtime/notifications.jsonl',
  });
  assert.equal(exposedConfig.host, '0.0.0.0');
  assert.equal(exposedConfig.localApiKey, 'change-me');
  assert.equal(exposedConfig.callbackForwardUrl, 'http://127.0.0.1:8081/pay/notify');
  assert.equal(exposedConfig.callbackForwardTimeoutMs, 3000);
  assert.ok(exposedConfig.callbackStorePath.endsWith(path.join('runtime', 'notifications.jsonl')));

  // 接入大西瓜：LOCALPAY_* 优先于旧变量名，避免和宿主项目自己的 HOST / PORT 冲突
  const integratedConfig = buildConfig({
    HOST: '0.0.0.0',
    PORT: '3000',
    LOCALPAY_MID: 'LOCAL_M',
    LOCALPAY_SECRET: 'LOCAL_S',
    LOCALPAY_HOST: '127.0.0.1',
    LOCALPAY_PORT: '3100',
    LOCALPAY_API_KEY: 'local-key',
    LOCALPAY_CHANNEL_CODE: '9999',
    LOCALPAY_NOTIFY_URL: 'https://live.example.com/api/pay/notify',
    LOCALPAY_UPSTREAM_BASE_URL: 'https://up.example.com/base/',
    LOCALPAY_CALLBACK_FORWARD_URL: 'http://127.0.0.1:3000/api/payment/callback/localpay',
    LOCALPAY_CALLBACK_STORE_PATH: 'runtime/integrated.jsonl',
    LOCALPAY_TIMEOUT_MS: '12000',
    LOCALPAY_CALLBACK_FORWARD_TIMEOUT_MS: '4000',
  });
  assert.equal(integratedConfig.merchantId, 'LOCAL_M');
  assert.equal(integratedConfig.merchantSecret, 'LOCAL_S');
  assert.equal(integratedConfig.host, '127.0.0.1');
  assert.equal(integratedConfig.port, 3100);
  assert.equal(integratedConfig.localApiKey, 'local-key');
  assert.equal(integratedConfig.defaultChannelCode, '9999');
  assert.equal(integratedConfig.defaultNotifyUrl, 'https://live.example.com/api/pay/notify');
  assert.equal(integratedConfig.upstreamBaseUrl, 'https://up.example.com/base');
  assert.equal(integratedConfig.callbackForwardUrl, 'http://127.0.0.1:3000/api/payment/callback/localpay');
  assert.equal(integratedConfig.callbackForwardTimeoutMs, 4000);
  assert.equal(integratedConfig.timeoutMs, 12000);
  assert.ok(integratedConfig.callbackStorePath.endsWith(path.join('runtime', 'integrated.jsonl')));

  assert.throws(
    () =>
      buildConfig({
        LOCALPAY_MID: 'M',
        LOCALPAY_SECRET: 'S',
        LOCALPAY_HOST: '0.0.0.0',
      }),
    (error) =>
      error instanceof ConfigError && error.errors.some((item) => item.includes('LOCAL_API_KEY')),
  );
});

test('创建订单：生成签名、补默认值并透传上游响应', async (t) => {
  const upstreamBody = {
    status: 0,
    errMsg: null,
    result: {
      tid: 'PK4712510946468534831',
      merOrderTid: 'ORDER_20261228_001',
      payUrl: null,
      payOrderStatus: 0,
      money: 0,
    },
    milliseconds: 1,
  };
  const mock = await startMockUpstream(() => ({ body: upstreamBody }));
  const api = await startApi(baseConfig({ upstreamBaseUrl: mock.url }));
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
  });

  const requestBody = {
    merOrderTid: 'ORDER_20261228_001',
    money: '100',
    channelCode: '3333',
    notifyUrl: 'https://cb.example.test/notify',
    returnUrl: 'https://shop.example.test/pay/return?order=ORDER_20261228_001',
    clientUserPayRemark: '测试备注',
    clientUserId: 'u001',
    clientUserName: '测试用户',
    clientIp: '203.0.113.10',
  };

  const response = await postJson(`${api.url}/api/pay/create`, requestBody);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.match(response.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  assert.deepEqual(await response.json(), upstreamBody);

  assert.equal(mock.requests.length, 1);
  const received = mock.requests[0];
  assert.equal(received.method, 'POST');
  assert.equal(received.url, '/api/services/app/Api_PayOrder/CreateOrderPay');
  assert.match(received.headers['content-type'], /^application\/x-www-form-urlencoded/);
  assert.equal(received.headers.accept, 'application/json');

  const signedParams = {
    mid: 'M_TEST',
    merOrderTid: 'ORDER_20261228_001',
    money: '100.00',
    channelCode: '3333',
    notifyUrl: 'https://cb.example.test/notify',
    returnUrl: 'https://shop.example.test/pay/return?order=ORDER_20261228_001',
    clientUserPayRemark: '测试备注',
    clientUserId: 'u001',
    clientUserName: '测试用户',
    clientIp: '203.0.113.10',
  };

  assert.deepEqual(received.form, {
    ...signedParams,
    sign: signParams(signedParams, 'test-secret'),
  });
});

test('创建订单：支持表单并自动补 channelCode 与 notifyUrl', async (t) => {
  const upstreamBody = { status: 0, errMsg: null, result: { tid: 'PK_PERMALINK' } };
  const mock = await startMockUpstream(() => ({ body: upstreamBody }));
  const api = await startApi(baseConfig({ upstreamBaseUrl: mock.url }));
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
  });

  const response = await postForm(`${api.url}/api/pay/create`, {
    merOrderTid: 'ORDER_FORM_001',
    money: '0.5',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), upstreamBody);

  const { form } = mock.requests[0];
  assert.equal(form.mid, 'M_TEST');
  assert.equal(form.channelCode, 'C_TEST');
  assert.equal(form.notifyUrl, 'https://callback.example.test/notify');
  assert.equal(form.money, '0.50');
  assert.equal(form.merOrderTid, 'ORDER_FORM_001');
});

test('创建订单：参数校验失败时返回 400 且不调用上游', async (t) => {
  const mock = await startMockUpstream(() => ({
    body: { status: 0, errMsg: null, result: { tid: 'SHOULD_NOT_HAPPEN' } },
  }));
  const api = await startApi(baseConfig({ upstreamBaseUrl: mock.url }));
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
  });

  const cases = [
    [{ money: '1.00' }, /merOrderTid/],
    [{ merOrderTid: 'bad id!', money: '1.00' }, /merOrderTid/],
    [{ merOrderTid: 'ORDER_OK', money: '1.234' }, /money/],
    [{ merOrderTid: 'ORDER_OK', money: '0.00' }, /大于 0/],
    [{ merOrderTid: 'ORDER_OK', money: '1.00', notifyUrl: 'https://cb.test/n?x=1' }, /notifyUrl/],
    [{ merOrderTid: 'ORDER_OK', money: '1.00', returnUrl: 'not-a-url' }, /returnUrl/],
    [{ merOrderTid: 'ORDER_OK', money: '1.00', mid: 'M_OTHER' }, /mid/],
    [{ merOrderTid: 'ORDER_OK', money: '1.00', sign: 'abc' }, /sign/],
    [{ merOrderTid: 'ORDER_OK', money: '1.00', foo: 'bar' }, /不支持的字段/],
    [{ merOrderTid: 123, money: '1.00' }, /字符串/],
  ];

  for (const [body, pattern] of cases) {
    const response = await postJson(`${api.url}/api/pay/create`, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    const payload = await response.json();
    assert.equal(payload.status, 1);
    assert.equal(payload.result, null);
    assert.match(payload.errMsg, pattern);
  }

  const badJson = await postJson(`${api.url}/api/pay/create`, '{bad json');
  assert.equal(badJson.status, 400);

  const wrongType = await fetch(`${api.url}/api/pay/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(wrongType.status, 415);

  assert.equal(mock.requests.length, 0);
});

test('创建订单：未配置默认值时要求传入 channelCode 和 notifyUrl', async (t) => {
  const mock = await startMockUpstream(() => ({
    body: { status: 0, errMsg: null, result: { tid: 'SHOULD_NOT_HAPPEN' } },
  }));
  const api = await startApi(
    baseConfig({
      upstreamBaseUrl: mock.url,
      defaultChannelCode: '',
      defaultNotifyUrl: '',
    }),
  );
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
  });

  const response = await postJson(`${api.url}/api/pay/create`, {
    merOrderTid: 'ORDER_NEEDS_DEFAULTS',
    money: '1.00',
  });
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.match(payload.errMsg, /channelCode/);
  assert.equal(mock.requests.length, 0);
});

test('查询订单：只向上下游传 mid、merOrderTid 和签名', async (t) => {
  const upstreamBody = {
    status: 0,
    errMsg: null,
    result: {
      tid: 'PK_QUERY',
      merOrderTid: 'ORDER_QUERY_001',
      payUrl: null,
      payOrderStatus: 1,
      money: 100,
      rate: 1,
      ratecommion: 2,
    },
    milliseconds: 2,
  };
  const mock = await startMockUpstream(() => ({ body: upstreamBody }));
  const api = await startApi(baseConfig({ upstreamBaseUrl: mock.url }));
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
  });

  const response = await postJson(`${api.url}/api/pay/query`, {
    merOrderTid: 'ORDER_QUERY_001',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), upstreamBody);

  const received = mock.requests[0];
  assert.equal(received.url, '/api/services/app/Api_PayOrder/QueryPayOrder');
  assert.deepEqual(received.form, {
    mid: 'M_TEST',
    merOrderTid: 'ORDER_QUERY_001',
    sign: signParams({ mid: 'M_TEST', merOrderTid: 'ORDER_QUERY_001' }, 'test-secret'),
  });

  const invalid = await postJson(`${api.url}/api/pay/query`, { merOrderTid: 'ORDER_QUERY_001', tid: 'PK' });
  assert.equal(invalid.status, 400);
  assert.equal(mock.requests.length, 1);
});

test('余额查询：自动传 mid 和签名并透传结果', async (t) => {
  const upstreamBody = {
    status: 0,
    errMsg: null,
    result: {
      merName: '测试商户',
      mid: 'M_TEST',
      Balance: 888.5,
    },
    milliseconds: 1,
  };
  const mock = await startMockUpstream(() => ({ body: upstreamBody }));
  const api = await startApi(baseConfig({ upstreamBaseUrl: mock.url }));
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
  });

  const response = await postJson(`${api.url}/api/pay/balance`, {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), upstreamBody);

  const received = mock.requests[0];
  assert.equal(received.method, 'POST');
  assert.equal(received.url, '/api/services/app/Api_PayOrder/QueryBalance');
  assert.deepEqual(received.form, {
    mid: 'M_TEST',
    sign: signParams({ mid: 'M_TEST' }, 'test-secret'),
  });

  const invalid = await postJson(`${api.url}/api/pay/balance`, { mid: 'M_OTHER' });
  assert.equal(invalid.status, 400);
  assert.equal(mock.requests.length, 1);
});

test('上游业务错误按原样透传，HTTP 错误转为 502', async (t) => {
  const businessError = { status: 1, errMsg: 'sign验签错误', result: null, milliseconds: 0 };
  const outcomes = [
    { body: businessError },
    { status: 500, body: { errMsg: '上游爆炸' } },
    { status: 200, body: '<html>not json</html>', contentType: 'text/html' },
  ];
  const mock = await startMockUpstream(() => outcomes.shift());
  const api = await startApi(baseConfig({ upstreamBaseUrl: mock.url }));
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
  });

  const businessResponse = await postJson(`${api.url}/api/pay/query`, { merOrderTid: 'ORDER_1' });
  assert.equal(businessResponse.status, 200);
  assert.deepEqual(await businessResponse.json(), businessError);

  const httpError = await postJson(`${api.url}/api/pay/query`, { merOrderTid: 'ORDER_2' });
  assert.equal(httpError.status, 502);
  const httpPayload = await httpError.json();
  assert.equal(httpPayload.status, 1);
  assert.match(httpPayload.errMsg, /HTTP 500/);
  assert.match(httpPayload.errMsg, /上游爆炸/);

  const badJson = await postJson(`${api.url}/api/pay/query`, { merOrderTid: 'ORDER_3' });
  assert.equal(badJson.status, 502);
  const badJsonPayload = await badJson.json();
  assert.match(badJsonPayload.errMsg, /非 JSON/);
});

test('上游超时返回 504', async (t) => {
  const mock = await startMockUpstream(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { body: { status: 0, errMsg: null, result: { tid: 'LATE' } } };
  });
  const api = await startApi(baseConfig({ upstreamBaseUrl: mock.url, timeoutMs: 50 }));
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
  });

  const response = await postJson(`${api.url}/api/pay/query`, { merOrderTid: 'ORDER_TIMEOUT' });
  assert.equal(response.status, 504);
  const payload = await response.json();
  assert.equal(payload.status, 1);
  assert.match(payload.errMsg, /超时/);
});

test('本地 API Key 校验同时支持 X-API-Key 和 Bearer', async (t) => {
  const upstreamBody = { status: 0, errMsg: null, result: { tid: 'PK_AUTH' } };
  const mock = await startMockUpstream(() => ({ body: upstreamBody }));
  const api = await startApi(
    baseConfig({
      upstreamBaseUrl: mock.url,
      localApiKey: 'local-secret-key',
    }),
  );
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
  });

  const noKey = await postJson(`${api.url}/api/pay/query`, { merOrderTid: 'ORDER_AUTH_1' });
  assert.equal(noKey.status, 401);
  assert.equal(mock.requests.length, 0);

  const wrongKey = await postJson(
    `${api.url}/api/pay/query`,
    { merOrderTid: 'ORDER_AUTH_2' },
    { 'X-API-Key': 'wrong' },
  );
  assert.equal(wrongKey.status, 401);
  assert.equal(mock.requests.length, 0);

  const headerKey = await postJson(
    `${api.url}/api/pay/query`,
    { merOrderTid: 'ORDER_AUTH_3' },
    { 'X-API-Key': 'local-secret-key' },
  );
  assert.equal(headerKey.status, 200);
  assert.equal(mock.requests.length, 1);

  const bearerKey = await postJson(
    `${api.url}/api/pay/query`,
    { merOrderTid: 'ORDER_AUTH_4' },
    { Authorization: 'Bearer local-secret-key' },
  );
  assert.equal(bearerKey.status, 200);
  assert.equal(mock.requests.length, 2);

  const health = await fetch(`${api.url}/health`);
  assert.equal(health.status, 200);
});

test('回调通知：验签、落盘并转发业务接口', async (t) => {
  const temp = makeTempStore();
  const callbackPayload = makeCallbackPayload();
  const mock = await startMockUpstream(() => ({ body: { received: true } }));
  const api = await startApi(
    baseConfig({
      upstreamBaseUrl: mock.url,
      localApiKey: 'local-secret-key',
      callbackStorePath: temp.storePath,
      callbackForwardUrl: `${mock.url}/business/callback`,
      callbackForwardTimeoutMs: 1000,
    }),
  );
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
    temp.cleanup();
  });

  const response = await postJson(`${api.url}/api/pay/notify`, callbackPayload);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await response.text(), 'success');

  assert.equal(mock.requests.length, 1);
  const forwarded = mock.requests[0];
  assert.equal(forwarded.method, 'POST');
  assert.equal(forwarded.url, '/business/callback');
  assert.match(forwarded.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(forwarded.raw), callbackPayload);
  assert.equal(forwarded.headers['x-request-id'], response.headers.get('x-request-id'));

  const lines = fs.readFileSync(temp.storePath, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]);
  assert.deepEqual(record.payload, callbackPayload);
  assert.equal(record.requestId, response.headers.get('x-request-id'));
  assert.ok(!Number.isNaN(Date.parse(record.receivedAt)));
});

test('回调通知：未配置转发时只落盘并返回 success', async (t) => {
  const temp = makeTempStore();
  const callbackPayload = makeCallbackPayload();
  const api = await startApi(
    baseConfig({
      callbackStorePath: temp.storePath,
    }),
  );
  t.after(async () => {
    await stopServer(api.server);
    temp.cleanup();
  });

  const response = await postJson(`${api.url}/api/pay/notify`, callbackPayload);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'success');

  const lines = fs.readFileSync(temp.storePath, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]).payload, callbackPayload);
});

test('回调通知：签名、字段或读取格式不合法时返回 fail 且不落盘', async (t) => {
  const temp = makeTempStore();
  const api = await startApi(baseConfig({ callbackStorePath: temp.storePath }));
  t.after(async () => {
    await stopServer(api.server);
    temp.cleanup();
  });

  const validPayload = makeCallbackPayload();
  const withoutSign = { ...validPayload };
  delete withoutSign.sign;

  const invalidCases = [
    { payload: { ...validPayload, sign: '0'.repeat(32) }, status: 400 },
    { payload: withoutSign, status: 400 },
    { payload: { ...validPayload, clientUserPayRemark: '被篡改的备注' }, status: 400 },
    { payload: makeCallbackPayload({ status: 9 }), status: 400 },
  ];

  for (const item of invalidCases) {
    const response = await postJson(`${api.url}/api/pay/notify`, item.payload);
    assert.equal(response.status, item.status);
    assert.equal(await response.text(), 'fail');
  }

  const wrongContentType = await postForm(`${api.url}/api/pay/notify`, validPayload);
  assert.equal(wrongContentType.status, 415);
  assert.equal(await wrongContentType.text(), 'fail');

  const badJson = await postJson(`${api.url}/api/pay/notify`, '{bad json');
  assert.equal(badJson.status, 400);
  assert.equal(await badJson.text(), 'fail');

  assert.equal(fs.existsSync(temp.storePath), false);
});

test('回调通知：转发业务失败时返回 fail，但原始回调已落盘', async (t) => {
  const temp = makeTempStore();
  const callbackPayload = makeCallbackPayload();
  const mock = await startMockUpstream(() => ({ status: 500, body: { accepted: false } }));
  const api = await startApi(
    baseConfig({
      upstreamBaseUrl: mock.url,
      callbackStorePath: temp.storePath,
      callbackForwardUrl: `${mock.url}/business/callback`,
    }),
  );
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
    temp.cleanup();
  });

  const response = await postJson(`${api.url}/api/pay/notify`, callbackPayload);
  assert.equal(response.status, 502);
  assert.equal(await response.text(), 'fail');
  assert.equal(mock.requests.length, 1);

  const lines = fs.readFileSync(temp.storePath, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]).payload, callbackPayload);
});

test('回调通知：转发超时返回 fail，但原始回调已落盘', async (t) => {
  const temp = makeTempStore();
  const callbackPayload = makeCallbackPayload();
  const mock = await startMockUpstream(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { body: { received: true } };
  });
  const api = await startApi(
    baseConfig({
      upstreamBaseUrl: mock.url,
      callbackStorePath: temp.storePath,
      callbackForwardUrl: `${mock.url}/business/callback`,
      callbackForwardTimeoutMs: 50,
    }),
  );
  t.after(async () => {
    await stopServer(api.server);
    await stopServer(mock.server);
    temp.cleanup();
  });

  const response = await postJson(`${api.url}/api/pay/notify`, callbackPayload);
  assert.equal(response.status, 504);
  assert.equal(await response.text(), 'fail');

  const lines = fs.readFileSync(temp.storePath, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
});

test('健康检查、404 与 405', async (t) => {
  const api = await startApi(baseConfig());
  t.after(async () => {
    await stopServer(api.server);
  });

  const health = await fetch(`${api.url}/health`);
  assert.equal(health.status, 200);
  const healthPayload = await health.json();
  assert.equal(healthPayload.status, 0);
  assert.equal(healthPayload.result.service, 'pay-local-api');

  const notFound = await fetch(`${api.url}/api/not-exist`);
  assert.equal(notFound.status, 404);

  const methodNotAllowed = await fetch(`${api.url}/api/pay/create`);
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get('allow'), 'POST');
});

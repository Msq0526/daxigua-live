import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyDotEnv, buildConfig } from './config.js';
import { ConfigError } from './errors.js';
import { createApiServer } from './app.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 接入大西瓜时由 systemd 传入 PAYAPI_ENV_FILE（指向大西瓜的 .env），
// 先把其中的 LOCALPAY_* 读进来；本服务自己的 .env 只补缺失项，不覆盖已有值。
const integrationEnvFile = process.env.PAYAPI_ENV_FILE;
if (integrationEnvFile) applyDotEnv(path.resolve(integrationEnvFile));
applyDotEnv(path.join(projectRoot, '.env'));

let config;
try {
  config = buildConfig(process.env);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error('配置无效：');
    for (const item of error.errors) console.error(`  - ${item}`);
    console.error('请先将 .env.example 复制为 .env，并填写商户号、商户密钥等信息。');
  } else {
    console.error('启动失败：', error);
  }
  process.exit(1);
}

const callbackDataDir = path.dirname(config.callbackStorePath);
try {
  fs.mkdirSync(callbackDataDir, { recursive: true, mode: 0o700 });
  fs.accessSync(callbackDataDir, fs.constants.W_OK);
} catch (error) {
  console.error(`启动失败：回调落盘目录不可写：${callbackDataDir}`);
  console.error(error && error.message ? error.message : String(error));
  console.error('请检查目录权限；Linux systemd 部署时需要同步配置 ReadWritePaths。');
  process.exit(1);
}

const server = createApiServer({ config });

server.on('error', (error) => {
  if (error && error.code === 'EADDRINUSE') {
    console.error(`启动失败：端口 ${config.port} 已被占用，请在 .env 中修改 PORT。`);
  } else if (error && error.code === 'EACCES') {
    console.error(`启动失败：没有权限监听 ${config.host}:${config.port}。`);
  } else {
    console.error('启动失败：', error);
  }
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : config.port;
  const host = config.host.includes(':') ? `[${config.host}]` : config.host;
  const baseUrl = `http://${host}:${port}`;

  console.log('本地支付接口已启动');
  console.log(`监听地址：${baseUrl}`);
  console.log(`下单接口：POST ${baseUrl}/api/pay/create`);
  console.log(`查单接口：POST ${baseUrl}/api/pay/query`);
  console.log(`余额查询：POST ${baseUrl}/api/pay/balance`);
  console.log(`回调接收：POST ${baseUrl}/api/pay/notify`);
  console.log(`健康检查：GET  ${baseUrl}/health`);
  console.log(`回调落盘：${config.callbackStorePath}`);
  console.log(`回调转发：${config.callbackForwardUrl ? '已配置' : '未配置（仅落盘）'}`);
  console.log(`上游地址：${config.upstreamBaseUrl}`);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`收到 ${signal}，正在关闭服务...`);
  server.close(() => process.exit(0));
  setTimeout(() => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    process.exit(0);
  }, 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

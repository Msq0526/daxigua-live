import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 把校验通过的回调追加写入 JSONL 文件。串行写入，避免并发回调写乱行。
 */
export class NotificationStore {
  constructor(filePath) {
    if (!filePath) throw new TypeError('回调落盘路径不能为空');
    this.filePath = path.resolve(filePath);
    this.queue = Promise.resolve();
  }

  async append(payload, requestId) {
    const record = {
      receivedAt: new Date().toISOString(),
      requestId,
      payload,
    };
    const line = `${JSON.stringify(record)}\n`;

    const task = this.queue
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        await fs.appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
      });

    this.queue = task.catch(() => {});
    return task;
  }
}

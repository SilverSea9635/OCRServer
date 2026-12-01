import { createClient } from 'redis';
import { REDIS_URL } from '../config.js';

try {
  const client = createClient({ url: REDIS_URL, socket: { reconnectStrategy: false } });
  // connect() 会拒绝并返回同一个连接错误，统一在下方报告，避免打印含密码的 URL。
  client.on('error', () => {});
  await client.connect();
  client.destroy();
} catch (error) {
  const authError = error.message.match(/^(WRONGPASS|NOAUTH|NOPERM)\b/);
  const reason = error.code || authError?.[0] || error.name;
  console.error(`Redis connection failed (${reason}).`);
  process.exitCode = 1;
}

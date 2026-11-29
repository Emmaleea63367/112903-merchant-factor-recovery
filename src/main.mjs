// 恢复服务入口。资料服务地址由 FEEDS_ORIGIN 指定，默认连接本机 4190。
// 恢复服务自身默认监听 127.0.0.1:4191，可通过 PORT / RECOVERY_PORT 修改。
// 设置 STATE_FILE 时会把办理状态写入该文件，便于重启后由支持台接着办理。

import { pathToFileURL } from 'node:url';
import { openRecovery } from './server.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const feedsOrigin = process.env.FEEDS_ORIGIN ?? 'http://127.0.0.1:4190';
  const port = Number(process.env.RECOVERY_PORT ?? process.env.PORT ?? 4191);
  const host = process.env.HOST ?? '127.0.0.1';
  const { server } = await openRecovery({
    feedsOrigin,
    port,
    host,
    stateFile: process.env.STATE_FILE ?? null,
  });
  console.log(`账号恢复服务就绪 http://${host}:${server.address().port}（资料源 ${feedsOrigin}）`);

  const shutdown = signal => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
    process.once(signal, () => {});
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

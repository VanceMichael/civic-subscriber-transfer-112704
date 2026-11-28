import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { DomainService } from './domain.mjs';
import { NetworkClient } from './network.mjs';
import { Store } from './store.mjs';

/**
 * 服务装配：
 *  DATA       业务资料 JSON（默认 data/records.json）
 *  NETWORK    运营商联调地址（如 http://127.0.0.1:8090）；不设则网络调用保持 submitted
 *  PORT       HTTP 端口（默认 8080）
 *  NOW        固定时钟（ISO 时间），便于演练；默认系统时钟
 */
export async function buildService({
  dataPath = new URL('../data/records.json', import.meta.url),
  networkUrl = process.env.NETWORK ?? null,
  now = process.env.NOW ? () => new Date(process.env.NOW) : () => new Date(),
} = {}) {
  const store = new Store();
  await store.seedFrom(dataPath);
  const network = networkUrl ? new NetworkClient({ baseUrl: networkUrl }) : null;
  const service = new DomainService(store, { network, now });
  return { store, service };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { service } = await buildService();
  const { server } = createApp(service);
  const port = Number(process.env.PORT ?? 8080);
  server.listen(port, '127.0.0.1', () => {
    console.log(`备用流量服务已就绪 http://127.0.0.1:${port}`);
    console.log('身份通过 x-actor 请求头传递，例如 {"role":"store","store":"store-k"}');
  });
}

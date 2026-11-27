import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultScript = new URL('../data/partner.json', import.meta.url);

export async function openPartner({ script = defaultScript, port = 0 } = {}) {
  const { routes } = JSON.parse(await readFile(script, 'utf8'));
  const counters = new Map();
  const server = createServer(async (request, response) => {
    // 等到请求体收齐，才能重现对方收到请求后断开的情形。
    for await (const chunk of request) {
      void chunk;
    }
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    const key = request.method + ' ' + pathname;
    const route = routes.find((candidate) =>
      candidate.method === request.method && candidate.path === pathname);
    const index = counters.get(key) ?? 0;
    counters.set(key, index + 1);
    const reply = route?.replies[Math.min(index, route.replies.length - 1)];

    if (reply?.drop) {
      request.socket.destroy();
      return;
    }
    if (!reply) {
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ message: '演练记录中没有该请求' }));
      return;
    }
    response.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', done);
  });
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { url } = await openPartner({
    script: process.argv[2] ?? defaultScript,
    port: Number(process.env.PORT ?? 8090),
  });
  console.log('本地联调服务已就绪 ' + url);
}

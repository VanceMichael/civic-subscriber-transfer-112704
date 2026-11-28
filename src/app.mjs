import { createServer } from 'node:http';
import { ApiError } from './errors.mjs';

const parseActor = (request) => {
  const raw = request.headers['x-actor'];
  if (!raw) return null;
  try {
    const actor = JSON.parse(raw);
    if (!actor.role) return null;
    return actor;
  } catch {
    return null;
  }
};

const send = (response, status, payload) => {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload, null, 2));
};

const readBody = async (request) => {
  let text = '';
  for await (const chunk of request) text += chunk;
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, 'bad_request', '请求体不是合法 JSON');
  }
};

/** 极小路由：/segments 中 :name 为路径参数。 */
const match = (pattern, pathname) => {
  const patternParts = pattern.split('/').filter(Boolean);
  const parts = pathname.split('/').filter(Boolean);
  if (patternParts.length !== parts.length) return null;
  const params = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    if (patternParts[i].startsWith(':')) params[patternParts[i].slice(1)] = decodeURIComponent(parts[i]);
    else if (patternParts[i] !== parts[i]) return null;
  }
  return params;
};

export function createApp(service) {
  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

  // 门店：报障/恢复/店长视图
  route('POST', '/outages', (body, params, actor, service) => service.reportOutage(actor, body));
  route('POST', '/outages/:id/restored', (body, params, actor, service) =>
    service.reportRestored(actor, { ...body, outage: params.id }));
  route('GET', '/stores/:id/outages', (body, params, actor, service) =>
    service.storeView(actor, params.id));

  // 运维：申报/查询/换卡/网络协同
  route('POST', '/connection-requests', (body, params, actor, service) =>
    service.createConnectionRequest(actor, body));
  route('GET', '/connection-requests', async (body, params, actor, service, request) =>
    service.listRequests(actor, {
      store: new URL(request.url, 'http://127.0.0.1').searchParams.get('store') ?? undefined,
      outage: new URL(request.url, 'http://127.0.0.1').searchParams.get('outage') ?? undefined,
    }));
  route('POST', '/card-switches', (body, params, actor, service) => service.switchCard(actor, body));
  route('POST', '/network/events', (body, params, actor, service) => service.ingestNetworkEvent(actor, body));
  route('POST', '/network/activations/:id/poll', (body, params, actor, service) =>
    service.pollActivation(actor, params.id));
  route('POST', '/usage', (body, params, actor, service) => service.reportUsage(actor, body));

  // 总部：台账、直接分配、撤回、到期清扫、资料维护
  route('GET', '/hq/ledger', (body, params, actor, service) => service.hqView(actor));
  route('POST', '/hq/allocations', (body, params, actor, service) => service.hqAllocate(actor, body));
  route('POST', '/hq/allocations/:id/withdraw', (body, params, actor, service) =>
    service.withdrawAllocation(actor, params.id));
  route('POST', '/hq/sweep-expired', (body, params, actor, service) => service.sweepExpired(actor));
  route('POST', '/admin/pools', (body, params, actor, service) => service.addPool(actor, body));
  route('POST', '/admin/stores', (body, params, actor, service) => service.addStore(actor, body));
  route('POST', '/admin/devices', (body, params, actor, service) => service.addDevice(actor, body));

  const handler = async (request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    try {
      const actor = parseActor(request);
      if (!actor) throw new ApiError(401, 'unauthorized', '请求头 x-actor 缺失或格式错误，示例：{"role":"store","store":"store-k"}');
      const found = routes
        .map((entry) => ({ entry, params: match(entry.pattern, pathname) }))
        .filter((candidate) => candidate.params && candidate.entry.method === request.method)[0];
      if (!found) throw new ApiError(404, 'not_found', '没有匹配的接口: ' + request.method + ' ' + pathname);
      const body = request.method === 'GET' ? {} : await readBody(request);
      const result = await found.entry.handler(body, found.params, actor, service, request);
      send(response, 200, { ok: true, data: result });
    } catch (error) {
      if (error instanceof ApiError) {
        send(response, error.status, { ok: false, error: { code: error.code, message: error.message, details: error.details } });
      } else {
        send(response, 500, { ok: false, error: { code: 'internal', message: error.message } });
      }
    }
  };

  const server = createServer(handler);
  return { server, handler };
}

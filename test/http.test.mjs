import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.mjs';
import { DomainService } from '../src/domain.mjs';
import { NetworkClient } from '../src/network.mjs';
import { Store } from '../src/store.mjs';
import { openPartner } from '../integration/partner.mjs';

const headers = (actor) => ({
  'content-type': 'application/json',
  'x-actor': JSON.stringify(actor),
});

async function startHttp(service) {
  const { server } = createApp(service);
  await new Promise((resolveServer) => server.listen(0, '127.0.0.1', resolveServer));
  const base = 'http://127.0.0.1:' + server.address().port;
  return {
    base,
    stop: () => new Promise((done) => server.close(done)),
  };
}

const call = async (base, method, path, actor, body) => {
  const response = await fetch(base + path, {
    method,
    headers: headers(actor),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  return { status: response.status, json };
};

test('HTTP 全链路：报障、申报、断线补确认、恢复、用量回收', async (t) => {
  // 用仓库自带的 partner 联调脚本（PUT start-a1 断线，GET 先 accepted 后 applied）
  const partner = await openPartner();
  t.after(() => new Promise((done) => partner.server.close(done)));

  const store = new Store();
  await store.seedFrom(new URL('../data/records.json', import.meta.url));
  const service = new DomainService(store, { network: new NetworkClient({ baseUrl: partner.url }) });
  const { base, stop } = await startHttp(service);
  t.after(stop);

  const hq = { role: 'hq' };
  const ops = { role: 'ops' };
  const storeK = { role: 'store', store: 'store-k' };

  // 身份头缺失 -> 401
  const noAuth = await fetch(base + '/hq/ledger');
  assert.equal(noAuth.status, 401);

  // 店长越权看总部台账 -> 403
  const denied = await call(base, 'GET', '/hq/ledger', storeK);
  assert.equal(denied.status, 403);

  // 店长视图：drop-k2 是新一轮中断，可直接查本门店
  const view = await call(base, 'GET', '/stores/store-k/outages', storeK);
  assert.equal(view.status, 200);
  assert.ok(view.json.data.outages.some((o) => o.outage === 'drop-k2' && o.state === 'active'));

  // 运维申报新设备连接（pos-k 在 drop-k2 轮次）
  const created = await call(base, 'POST', '/connection-requests', ops, {
    outage: 'drop-k2', device: 'pos-k', purpose: '柜台收银', mb: 400,
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.data.state, 'processing');
  // 从内存取本服务生成的激活编号（partner 按编号空间响应，事件通道用于补送结果）
  const reqRecord = store.listRequests().find((r) => r.outage === 'drop-k2');
  const actId = store.getAllocation(reqRecord.allocationId).activationId;
  assert.ok(actId);

  // partner 脚本按编号空间响应；这里对本服务生成的编号用事件通道补成功
  const event = await call(base, 'POST', '/network/events', ops, {
    id: actId, state: 'applied', effectiveAt: '2027-03-01T01:00:00Z',
  });
  assert.equal(event.status, 200);
  assert.equal(event.json.data.state, 'applied');

  // 店长视图出现已确认可用设备
  const view2 = await call(base, 'GET', '/stores/store-k/outages', storeK);
  assert.ok(view2.json.data.outages.find((o) => o.outage === 'drop-k2').confirmedDevices.includes('pos-k'));

  // 店长报恢复
  const restored = await call(base, 'POST', '/outages/drop-k2/restored', storeK, {});
  assert.equal(restored.status, 200);
  assert.equal(restored.json.data.state, 'restored');
  const allocation = store.getAllocation(reqRecord.allocationId);
  assert.equal(allocation.permit, false);
  const stopRecord = store.listActivations().find((r) => r.kind === 'disable' && r.target === actId);
  assert.ok(stopRecord);

  // 停用确认 + 最终用量 -> 释放
  await call(base, 'POST', '/network/events', ops, {
    id: stopRecord.id, state: 'applied', effectiveAt: '2027-03-01T02:00:00Z',
  });
  const usage = await call(base, 'POST', '/usage', ops, {
    activation: actId, source: 'k2-final', rev: 1, mb: 150, final: true,
  });
  assert.equal(usage.status, 200);
  assert.equal(store.getAllocation(reqRecord.allocationId).state, 'released');
  assert.equal(usage.json.data.usedMb >= 150, true);
});

test('对接 partner 脚本：PUT 断线后 GET 轮询从 accepted 到 applied', async (t) => {
  const partner = await openPartner();
  t.after(() => new Promise((done) => partner.server.close(done)));
  const network = new NetworkClient({ baseUrl: partner.url });

  // 直接走资料里的 start-a1 编号：第一次 PUT 断线
  const record = { id: 'start-a1', kind: 'enable', card: 'ic-50', mb: 400 };
  const putResult = await network.putActivation(record);
  assert.equal(putResult.transport, 'offline'); // 结果未知，业务侧应保留 submitted

  const first = await network.queryActivation('start-a1');
  assert.equal(first.body.state, 'accepted');
  const second = await network.queryActivation('start-a1');
  assert.equal(second.body.state, 'applied');
  assert.equal(second.body.effectiveAt, '2027-03-01T00:03:00Z');

  // stop-a1 已生效
  const stop = await network.queryActivation('stop-a1');
  assert.equal(stop.body.state, 'applied');
});

test('参数校验与未知资源返回规范错误体', async (t) => {
  const store = new Store();
  const service = new DomainService(store);
  const { base, stop } = await startHttp(service);
  t.after(stop);
  const hq = { role: 'hq' };

  const badPool = await call(base, 'POST', '/admin/pools', hq, { id: 'x', totalMb: -1 });
  assert.equal(badPool.status, 400);
  assert.equal(badPool.json.error.code, 'bad_request');

  const unknown = await call(base, 'GET', '/stores/nope/outages', hq);
  assert.equal(unknown.status, 404);

  const noRoute = await call(base, 'DELETE', '/nope', hq);
  assert.equal(noRoute.status, 404);
});

test('总部台账视图按包给出已用/在途/可重新分配与冻结说明', async (t) => {
  const store = new Store();
  await store.seedFrom(new URL('../data/records.json', import.meta.url));
  const service = new DomainService(store);
  const { base, stop } = await startHttp(service);
  t.after(stop);

  const ledger = await call(base, 'GET', '/hq/ledger', { role: 'hq' });
  assert.equal(ledger.status, 200);
  const carrierA = ledger.json.data.pools.find((p) => p.pool === 'carrier-a');
  assert.equal(carrierA.usedMb, 505);
  assert.equal(carrierA.heldMb, 425);
  assert.ok(Array.isArray(carrierA.buckets));
  assert.equal(carrierA.buckets.find((b) => b.bucket === 'shared').capacityMb, 600);
});

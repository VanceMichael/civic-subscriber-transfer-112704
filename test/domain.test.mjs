import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../src/errors.mjs';
import { ACTORS, buildHarness, seedBasicTopology, storeActor } from './helpers.mjs';

const expectError = async (fn, status, code) => {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, status);
    if (code) assert.equal(error.code, code);
    return;
  }
  assert.fail('预期抛出错误但没有抛出');
};

test('报障→申报→网络受理与生效：运营端能区分处理中和已生效', async () => {
  const { service } = await buildHarness();
  seedBasicTopology(service);
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  const request = await service.createConnectionRequest(ACTORS.ops, {
    outage: service.store.listOutages()[0].id, device: 'd1', purpose: '收银', mb: 300,
  });
  assert.equal(request.state, 'processing');
  assert.equal(request.networkState, 'accepted'); // 运营商受理但设备还没真正在用
  assert.equal(request.allocation.permit, false);

  const activationId = service.store.getAllocation(request.allocationId).activationId;
  await service.ingestNetworkEvent(ACTORS.ops, {
    id: activationId, state: 'applied', effectiveAt: '2027-03-02T00:05:00Z',
  });
  const after = service.listRequests(ACTORS.ops)[0];
  assert.equal(after.state, 'active');
  assert.equal(after.networkState, 'applied');
  assert.equal(after.allocation.permit, true);
  const view = service.storeView(storeActor('s1'), 's1');
  assert.deepEqual(view.outages[0].confirmedDevices, ['d1']);
});

test('开通请求断线后网络侧才报成功：submitted 保留，轮询可补确认', async () => {
  const { service, network } = await buildHarness();
  seedBasicTopology(service);
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  const outageId = service.store.listOutages()[0].id;
  const req = await service.createConnectionRequest(ACTORS.ops, {
    outage: outageId, device: 'd1', purpose: '收银',
  });
  const activationId = service.store.getAllocation(req.allocationId).activationId;
  // 模拟 PUT 当时断线：记录停在 submitted，分配不发许可
  const activation = service.store.getActivation(activationId);
  activation.state = 'submitted';
  const allocation = service.store.getAllocation(req.allocationId);
  allocation.state = 'activating';
  allocation.permit = false;

  // GET 轮询先返回 accepted，再返回 applied
  network.queue(activationId, { body: { id: activationId, state: 'accepted' } });
  const polled1 = await service.pollActivation(ACTORS.ops, activationId);
  assert.equal(polled1.state, 'accepted');
  assert.equal(service.store.getAllocation(req.allocationId).permit, false);

  network.queue(activationId, {
    body: { id: activationId, state: 'applied', effectiveAt: '2027-03-02T00:09:00Z' },
  });
  const polled2 = await service.pollActivation(ACTORS.ops, activationId);
  assert.equal(polled2.state, 'applied');
  assert.equal(service.store.getAllocation(req.allocationId).permit, true);
});

test('两间门店竞争最后一个共享份额：关键设备优先，同类按受理时间', async () => {
  const { service } = await buildHarness();
  // 包总量 500、无预留；三台设备各需 200
  await service.addPool(ACTORS.hq, { id: 'p', totalMb: 500, reservedMb: {} });
  await service.addStore(ACTORS.hq, { id: 'a', region: 'east' });
  await service.addStore(ACTORS.hq, { id: 'b', region: 'east' });
  await service.addStore(ACTORS.hq, { id: 'c', region: 'east' });
  await service.addDevice(ACTORS.hq, { id: 'crit', store: 'a', critical: true, minimumMb: 200, cards: { p: 'ic1' } });
  await service.addDevice(ACTORS.hq, { id: 'norm1', store: 'b', critical: false, minimumMb: 200, cards: { p: 'ic2' } });
  await service.addDevice(ACTORS.hq, { id: 'norm2', store: 'c', critical: false, minimumMb: 200, cards: { p: 'ic3' } });

  await service.reportOutage(storeActor('a'), { store: 'a' });
  await service.reportOutage(storeActor('b'), { store: 'b' });
  await service.reportOutage(storeActor('c'), { store: 'c' });
  const outages = service.store.listOutages();
  const oa = outages.find((o) => o.store === 'a').id;
  const ob = outages.find((o) => o.store === 'b').id;
  const oc = outages.find((o) => o.store === 'c').id;

  // 先让 b、c 的普通设备占掉 400
  const rb = await service.createConnectionRequest(ACTORS.ops, { outage: ob, device: 'norm1', purpose: 'x', mb: 200 });
  const rc = await service.createConnectionRequest(ACTORS.ops, { outage: oc, device: 'norm2', purpose: 'x', mb: 200 });
  assert.equal(rb.state, 'processing');
  assert.equal(rc.state, 'processing');

  // 只剩 100：关键设备也低于最小可用量，明确无法开通
  const criticalReq = await service.createConnectionRequest(ACTORS.ops, { outage: oa, device: 'crit', purpose: 'x' });
  assert.equal(criticalReq.state, 'unavailable');
  assert.match(criticalReq.unavailableReason, /最小可用量/);

  // 撤回一笔腾出 200：容量变化触发调度，关键设备的申报复活并优先拿到
  await service.withdrawAllocation(ACTORS.hq, rb.allocationId);
  const retryView = service.listRequests(ACTORS.ops).find((row) => row.device === 'crit');
  assert.equal(retryView.state, 'processing');
  assert.equal(retryView.allocation.pool, 'p');

  // 同类竞争：再腾一笔，先受理的先得
  await service.withdrawAllocation(ACTORS.hq, rc.allocationId);
  const first = await service.createConnectionRequest(ACTORS.ops, { outage: ob, device: 'norm1', purpose: 'x', clientId: 'n1' });
  const second = await service.createConnectionRequest(ACTORS.ops, { outage: oc, device: 'norm2', purpose: 'x', clientId: 'n2' });
  assert.equal(first.state, 'processing');
  assert.equal(second.state, 'unavailable');
});

test('部分余量低于最小可用量时不承诺，并提示可换另一张卡', async () => {
  const { service } = await buildHarness();
  await service.addPool(ACTORS.hq, { id: 'p1', totalMb: 260, reservedMb: {} });
  await service.addPool(ACTORS.hq, { id: 'p2', totalMb: 500, reservedMb: {} });
  await service.addStore(ACTORS.hq, { id: 's', region: 'east' });
  await service.addDevice(ACTORS.hq, {
    id: 'd', store: 's', critical: false, minimumMb: 300,
    cards: { p1: 'ic-1', p2: 'ic-2' },
  });
  await service.reportOutage(storeActor('s'), { store: 's' });
  const outageId = service.store.listOutages()[0].id;
  const request = await service.createConnectionRequest(ACTORS.ops, { outage: outageId, device: 'd', purpose: '自助柜' });
  // p1 只剩 260 < 300 被跳过，p2 满足
  assert.equal(request.state, 'processing');
  assert.equal(request.allocation.pool, 'p2');

  // 撤回 d 的分配；另一台设备随后占掉 p2 的 300，使 p2 仅剩 200、p1 仅 260，都低于 d 的 300
  await service.withdrawAllocation(ACTORS.hq, request.allocationId);
  await service.addDevice(ACTORS.hq, {
    id: 'd-other', store: 's', critical: false, minimumMb: 300,
    cards: { p2: 'ic-9' },
  });
  const other = await service.createConnectionRequest(ACTORS.ops, {
    outage: outageId, device: 'd-other', purpose: '占满 p2', mb: 300,
  });
  assert.equal(other.allocation.pool, 'p2');
  const stuck = await service.createConnectionRequest(ACTORS.ops, { outage: outageId, device: 'd', purpose: '自助柜', clientId: 'stuck' });
  assert.equal(stuck.state, 'unavailable');
  const view = service.storeView(storeActor('s'), 's');
  assert.ok(view.outages[0].cardsToReplace.some((row) => row.device === 'd'));
});

test('地区预留只用于该区并发故障的关键设备，普通门店走共享桶', async () => {
  const { service } = await buildHarness();
  await service.addPool(ACTORS.hq, { id: 'p', totalMb: 1000, reservedMb: { east: 300 } });
  await service.addStore(ACTORS.hq, { id: 's1', region: 'east' });
  await service.addStore(ACTORS.hq, { id: 's2', region: 'east' });
  await service.addDevice(ACTORS.hq, { id: 'crit1', store: 's1', critical: true, minimumMb: 200, cards: { p: 'ic1' } });
  await service.addDevice(ACTORS.hq, { id: 'crit2', store: 's2', critical: true, minimumMb: 200, cards: { p: 'ic2' } });
  await service.addDevice(ACTORS.hq, { id: 'norm', store: 's1', critical: false, minimumMb: 200, cards: { p: 'ic3' } });

  // 只有一间店中断：不满足并发故障，关键设备也只能用共享
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  const o1 = service.store.listOutages()[0].id;
  const single = await service.createConnectionRequest(ACTORS.ops, { outage: o1, device: 'crit1', purpose: 'x' });
  assert.equal(single.allocation.reserveRegion, null);

  // 第二间店中断：满足并发条件，关键设备进预留桶
  await service.reportOutage(storeActor('s2'), { store: 's2' });
  const o2 = service.store.listOutages().find((o) => o.store === 's2').id;
  const reserved = await service.createConnectionRequest(ACTORS.ops, { outage: o2, device: 'crit2', purpose: 'x' });
  assert.equal(reserved.allocation.reserveRegion, 'east');

  // 非关键设备即使并发故障也不能用预留
  const normal = await service.createConnectionRequest(ACTORS.ops, { outage: o1, device: 'norm', purpose: 'x' });
  assert.equal(normal.allocation.reserveRegion, null);

  const ledger = service.ledger.poolView('p');
  const reserveBucket = ledger.buckets.find((b) => b.region === 'east');
  assert.equal(reserveBucket.heldMb, 200);
  const shared = ledger.buckets.find((b) => b.region === null);
  assert.equal(shared.heldMb, 400);
});

test('未确认恢复的会话继续守住容量，余额不会被另一门店重复承诺', async () => {
  const { service } = await buildHarness();
  await service.addPool(ACTORS.hq, { id: 'p', totalMb: 300, reservedMb: {} });
  await service.addStore(ACTORS.hq, { id: 's1', region: 'east' });
  await service.addStore(ACTORS.hq, { id: 's2', region: 'east' });
  await service.addDevice(ACTORS.hq, { id: 'd1', store: 's1', critical: true, minimumMb: 200, cards: { p: 'ic1' } });
  await service.addDevice(ACTORS.hq, { id: 'd2', store: 's2', critical: true, minimumMb: 200, cards: { p: 'ic2' } });
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  await service.reportOutage(storeActor('s2'), { store: 's2' });
  const [o1, o2] = service.store.listOutages().map((o) => o.id);

  const first = await service.createConnectionRequest(ACTORS.ops, { outage: o1, device: 'd1', purpose: 'x', mb: 200 });
  const second = await service.createConnectionRequest(ACTORS.ops, { outage: o2, device: 'd2', purpose: 'x', mb: 200 });
  assert.equal(first.state, 'processing');
  assert.equal(second.state, 'unavailable'); // 剩 100，第一笔被守住

  // 店长报恢复：停用未确认前余额仍被守住，第二家仍不可开通
  await service.reportRestored(storeActor('s1'), { outage: o1 });
  const view = service.ledger.poolView('p');
  assert.equal(view.heldMb, 200);
  assert.equal(view.freeMb, 100);

  // 停用确认但最终用量未到：继续守住
  const allocation = service.store.getAllocation(first.allocationId);
  const stop = service.store.listActivations().find((r) => r.kind === 'disable' && r.target === allocation.activationId);
  await service.ingestNetworkEvent(ACTORS.ops, { id: stop.id, state: 'applied', effectiveAt: '2027-03-02T01:00:00Z' });
  assert.equal(service.store.getAllocation(first.allocationId).state, 'pending_stop');
  assert.equal(service.ledger.poolView('p').heldMb, 200);

  // 最终用量到达（实际只用 80）：第一笔释放，已用 80 永久留在包内；
  // 腾出来的空间立即由排队等待的第二家承接（不重复承诺、也不让额度闲置）
  await service.reportUsage(ACTORS.ops, {
    activation: allocation.activationId, source: 'u1', rev: 1, mb: 80, final: true,
  });
  const settled = service.ledger.poolView('p');
  assert.equal(service.store.getAllocation(first.allocationId).state, 'released');
  assert.equal(settled.usedMb, 80);
  assert.equal(settled.heldMb, 200); // 第二家 d2 承接
  assert.equal(settled.freeMb, 20); // 300 - 80 - 200
  const secondAfter = service.listRequests(ACTORS.ops).find((row) => row.device === 'd2');
  assert.equal(secondAfter.state, 'processing');
});

test('双卡切换：网络侧短暂两份开通记录，但设备只有一份许可，两个包各自计费', async () => {
  const { service } = await buildHarness();
  seedBasicTopology(service);
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  const outageId = service.store.listOutages()[0].id;
  const first = await service.createConnectionRequest(ACTORS.ops, {
    outage: outageId, device: 'd1', purpose: '收银', mb: 300, pool: 'carrier-a',
  });
  const oldActivation = service.store.getAllocation(first.allocationId).activationId;
  await service.ingestNetworkEvent(ACTORS.ops, { id: oldActivation, state: 'applied', effectiveAt: '2027-03-02T00:05:00Z' });
  assert.equal(service.store.getAllocation(first.allocationId).permit, true);

  // 切换到 carrier-b
  const sw = await service.switchCard(ACTORS.ops, { outage: outageId, device: 'd1', pool: 'carrier-b', purpose: '主卡信号差' });
  const newAllocation = service.store.getAllocation(sw.allocationId);
  const oldAllocation = service.store.getAllocation(first.allocationId);

  // 新卡未生效前：旧许可仍有效
  assert.equal(oldAllocation.permit, true);
  assert.equal(newAllocation.permit, false);
  assert.equal(['stopping', 'pending_stop'].includes(oldAllocation.state), true);

  // 两份 enable 开通记录同时存在且都可能计费
  const enables = service.store.listActivations().filter((r) => r.kind === 'enable');
  assert.equal(enables.length, 2);
  const ledgerA = service.ledger.poolView('carrier-a');
  const ledgerB = service.ledger.poolView('carrier-b');
  assert.equal(ledgerA.heldMb, 300); // 旧卡停用结果未明，继续占 carrier-a
  assert.equal(ledgerB.heldMb, newAllocation.mb);

  // 新卡生效：许可转移，但旧卡不视为已关闭
  await service.ingestNetworkEvent(ACTORS.ops, { id: newAllocation.activationId, state: 'applied', effectiveAt: '2027-03-02T00:20:00Z' });
  assert.equal(newAllocation.permit, true);
  assert.equal(oldAllocation.permit, false);
  const oldEnable = service.store.getActivation(oldActivation);
  assert.notEqual(oldEnable.state, 'stopped'); // 不能把许可转移当作旧卡已关闭
  const permits = service.store.listAllocations().filter((a) => a.permit && a.device === 'd1');
  assert.equal(permits.length, 1);

  // 旧卡停用确认 + 最终用量后，carrier-a 才释放
  const stop = service.store.listActivations().find((r) => r.kind === 'disable' && r.target === oldActivation);
  await service.ingestNetworkEvent(ACTORS.ops, { id: stop.id, state: 'applied', effectiveAt: '2027-03-02T00:25:00Z' });
  await service.reportUsage(ACTORS.ops, { activation: oldActivation, source: 'ua', rev: 1, mb: 120, final: true });
  assert.equal(service.store.getAllocation(oldAllocation.id).state, 'released');
  assert.equal(service.ledger.poolView('carrier-a').heldMb, 0);
  assert.equal(service.ledger.poolView('carrier-a').usedMb, 120);
});

test('总部撤回未开通分配，不影响其他门店已确认可用的设备', async () => {
  const { service } = await buildHarness();
  seedBasicTopology(service);
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  await service.reportOutage(storeActor('s2'), { store: 's2' });
  const [o1, o2] = service.store.listOutages().map((o) => o.id);
  const r1 = await service.createConnectionRequest(ACTORS.ops, { outage: o1, device: 'd1', purpose: 'x' });
  const r2 = await service.createConnectionRequest(ACTORS.ops, { outage: o2, device: 'd2', purpose: 'x' });
  await service.ingestNetworkEvent(ACTORS.ops, {
    id: service.store.getAllocation(r2.allocationId).activationId,
    state: 'applied', effectiveAt: '2027-03-02T00:10:00Z',
  });

  await service.withdrawAllocation(ACTORS.hq, r1.allocationId);
  assert.equal(service.store.getAllocation(r1.allocationId).state, 'withdrawn');
  // 已生效的别家设备不受影响
  assert.equal(service.store.getAllocation(r2.allocationId).state, 'active');
  assert.equal(service.store.getAllocation(r2.allocationId).permit, true);

  await expectError(
    async () => service.withdrawAllocation(ACTORS.hq, r2.allocationId),
    409, 'conflict',
  );
});

test('过期/已撤回的开通迟到成功：不恢复许可，自动追办停用并查明用量', async () => {
  const { service } = await buildHarness();
  seedBasicTopology(service);
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  const outageId = service.store.listOutages()[0].id;
  const request = await service.createConnectionRequest(ACTORS.ops, { outage: outageId, device: 'd1', purpose: 'x' });
  const allocation = service.store.getAllocation(request.allocationId);
  const activationId = allocation.activationId;

  await service.withdrawAllocation(ACTORS.hq, allocation.id);
  // 开通尚未生效（仅受理），撤回同时已追办 disable
  assert.equal(['submitted', 'accepted'].includes(service.store.getActivation(activationId).state), true);
  const earlyStop = service.store.listActivations().find((r) => r.kind === 'disable' && r.target === activationId);
  assert.ok(earlyStop);

  // 网络方这时才报开通成功
  await service.ingestNetworkEvent(ACTORS.ops, { id: activationId, state: 'applied', effectiveAt: '2027-03-02T02:00:00Z' });
  assert.equal(allocation.permit, false); // 许可没有被补送结果恢复
  assert.equal(allocation.state, 'pending_stop');
  const stop = service.store.listActivations().find((r) => r.kind === 'disable' && r.target === activationId);
  assert.ok(stop);

  // 追办停用完成、最终用量回收
  await service.ingestNetworkEvent(ACTORS.ops, { id: stop.id, state: 'applied', effectiveAt: '2027-03-02T02:10:00Z' });
  await service.reportUsage(ACTORS.ops, { activation: activationId, source: 'late', rev: 1, mb: 60, final: true });
  assert.equal(allocation.state, 'released');
  assert.equal(service.ledger.poolView('carrier-a').usedMb, 60);
});

test('用量更正导致超额：冻结该包新分配并说明缺口，其他包仍可申请', async () => {
  const { service } = await buildHarness();
  seedBasicTopology(service);
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  const outageId = service.store.listOutages()[0].id;
  const request = await service.createConnectionRequest(ACTORS.ops, {
    outage: outageId, device: 'd1', purpose: 'x', mb: 300, pool: 'carrier-b',
  });
  const activationId = service.store.getAllocation(request.allocationId).activationId;

  await service.reportUsage(ACTORS.ops, { activation: activationId, source: 'u', rev: 1, mb: 100 });
  await service.reportUsage(ACTORS.ops, { activation: activationId, source: 'u', rev: 2, mb: 900 });
  const pool = service.store.getPool('carrier-b');
  assert.equal(pool.frozen.gapMb, 100);
  assert.match(pool.frozen.reason, /超额/);

  // 旧 rev 被拒
  await expectError(
    async () => service.reportUsage(ACTORS.ops, { activation: activationId, source: 'u', rev: 1, mb: 1 }),
    409, 'conflict',
  );

  // 新设备：carrier-b 停发，自动落到有余量的 carrier-a
  await service.addDevice(ACTORS.hq, { id: 'd3', store: 's1', critical: false, minimumMb: 100, cards: { 'carrier-b': 'ic-b3', 'carrier-a': 'ic-a3' } });
  const fallback = await service.createConnectionRequest(ACTORS.ops, { outage: outageId, device: 'd3', purpose: '改用有余量的包' });
  assert.equal(fallback.allocation.pool, 'carrier-a');
  assert.equal(fallback.state, 'processing');
});

test('店长恢复后再次断网：旧停用回报不能结束新一轮可用连接', async () => {
  const { service } = await buildHarness();
  seedBasicTopology(service);
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  const o1 = service.store.listOutages()[0].id;
  const r1 = await service.createConnectionRequest(ACTORS.ops, { outage: o1, device: 'd1', purpose: 'x' });
  const oldActivation = service.store.getAllocation(r1.allocationId).activationId;
  await service.ingestNetworkEvent(ACTORS.ops, { id: oldActivation, state: 'applied', effectiveAt: '2027-03-02T00:05:00Z' });

  await service.reportRestored(storeActor('s1'), { outage: o1 });
  const stop = service.store.listActivations().find((r) => r.kind === 'disable' && r.target === oldActivation);

  // 新一轮断网与新申请
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  const o2 = service.store.listOutages().find((o) => o.id !== o1).id;
  const r2 = await service.createConnectionRequest(ACTORS.ops, { outage: o2, device: 'd1', purpose: '第二轮', clientId: 'round2' });
  const newActivation = service.store.getAllocation(r2.allocationId).activationId;
  await service.ingestNetworkEvent(ACTORS.ops, { id: newActivation, state: 'applied', effectiveAt: '2027-03-02T03:00:00Z' });
  assert.equal(service.store.getAllocation(r2.allocationId).permit, true);

  // 旧卡停用结果这时才到：只影响旧轮次
  await service.ingestNetworkEvent(ACTORS.ops, { id: stop.id, state: 'applied', effectiveAt: '2027-03-02T03:05:00Z' });
  assert.equal(service.store.getAllocation(r2.allocationId).permit, true);
  assert.equal(service.store.getAllocation(r1.allocationId).state, 'pending_stop');

  // 旧卡最终用量只结旧账
  await service.reportUsage(ACTORS.ops, { activation: oldActivation, source: 'old', rev: 1, mb: 50, final: true });
  assert.equal(service.store.getAllocation(r1.allocationId).state, 'released');
  assert.equal(service.store.getAllocation(r2.allocationId).state, 'active');
});

test('同一组接口支持第二个地区的新门店、设备和流量包', async () => {
  const { service } = await buildHarness();
  seedBasicTopology(service);
  await service.addPool(ACTORS.hq, { id: 'carrier-c', totalMb: 600, reservedMb: { north: 300 } });
  await service.addStore(ACTORS.hq, { id: 'n1', region: 'north' });
  await service.addStore(ACTORS.hq, { id: 'n2', region: 'north' });
  await service.addDevice(ACTORS.hq, { id: 'nd1', store: 'n1', critical: true, minimumMb: 120, cards: { 'carrier-c': 'ic-c1' } });
  await service.addDevice(ACTORS.hq, { id: 'nd2', store: 'n2', critical: true, minimumMb: 120, cards: { 'carrier-c': 'ic-c2' } });

  await service.reportOutage(storeActor('n1'), { store: 'n1' });
  await service.reportOutage(storeActor('n2'), { store: 'n2' });
  const no1 = service.store.listOutages().find((o) => o.store === 'n1').id;
  const no2 = service.store.listOutages().find((o) => o.store === 'n2').id;
  const r1 = await service.createConnectionRequest(ACTORS.ops, { outage: no1, device: 'nd1', purpose: '新区柜台' });
  const r2 = await service.createConnectionRequest(ACTORS.ops, { outage: no2, device: 'nd2', purpose: '新区自提柜' });
  assert.equal(r1.allocation.reserveRegion, 'north');
  assert.equal(r2.allocation.reserveRegion, 'north');
  const ledger = service.ledger.poolView('carrier-c');
  assert.equal(ledger.buckets.find((b) => b.region === 'north').heldMb, 240);

  const view = service.storeView(storeActor('n1'), 'n1');
  assert.equal(view.store, 'n1');
  assert.equal(view.outages[0].outage, no1);
});

test('权限边界：店长只能看本店，申报与总部操作有角色限制', async () => {
  const { service } = await buildHarness();
  seedBasicTopology(service);
  await expectError(() => service.storeView(storeActor('s1'), 's2'), 403, 'forbidden');
  await service.reportOutage(storeActor('s1'), { store: 's1' });
  const outageId = service.store.listOutages()[0].id;
  await expectError(
    async () => service.createConnectionRequest(storeActor('s1'), { outage: outageId, device: 'd1', purpose: 'x' }),
    403, 'forbidden',
  );
  await expectError(() => service.hqView(storeActor('s1')), 403, 'forbidden');
});

test('带运营商偏好的申报不会被自己的排队预占挡住（自阻挡回归）', async () => {
  const harness = await buildHarness({ seed: true });
  const { service } = harness;
  // carrier-b 共享桶 500，申报 420 + 偏好 carrier-b；若把自身计入预占会误判只剩 80
  const request = await service.createConnectionRequest(ACTORS.ops, {
    outage: 'drop-k2', device: 'pos-k', purpose: '柜台收银', mb: 420, pool: 'carrier-b',
  });
  assert.equal(request.state, 'processing');
  assert.equal(request.allocation.pool, 'carrier-b');
  assert.equal(request.allocation.mb, 420);
});

test('种子资料：超用更正场景下台账口径正确（已用/在持/可重分配）', async () => {
  const harness = await buildHarness({ seed: true });
  const { service, store } = harness;
  const view = service.ledger.poolView('carrier-a');
  assert.equal(view.usedMb, 505); // u55 以 rev=2 全量替换
  // drop-k1 已恢复：amount-a1 released；drop-q1 仍在中断：amount-a2 持有 425
  assert.equal(view.heldMb, 425);
  assert.equal(view.freeMb, 900 - 505 - 425);
  // carrier-b 的 amount-b1 属于已恢复轮次
  const b1 = store.getAllocation('amount-b1');
  assert.equal(b1.state, 'released');

  // 桶级用量之和必须等于包级用量；桶容量之和等于包总量
  const bucketUsed = view.buckets.reduce((sum, bucket) => sum + bucket.usedMb, 0);
  assert.equal(bucketUsed, view.usedMb);
  const bucketCapacity = view.buckets.reduce((sum, bucket) => sum + bucket.capacityMb, 0);
  assert.equal(bucketCapacity, view.totalMb);
  const bucketFree = view.buckets.reduce((sum, bucket) => sum + bucket.freeMb, 0);
  assert.equal(bucketFree, view.freeMb);
});

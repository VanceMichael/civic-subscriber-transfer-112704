import { readFile } from 'node:fs/promises';

/**
 * 内存状态库。单进程内同步变更；所有领域对象集中在此，
 * 领域服务只通过本模块的查询/写入方法操作，方便整体核对额度。
 */
export class Store {
  constructor() {
    this.pools = new Map(); // id -> { id, totalMb, reservedMb: Map(region->mb), frozen: false | { gapMb, reason, at } }
    this.stores = new Map(); // id -> { id, region }
    this.devices = new Map(); // id -> { id, store, critical, minimumMb, cards: Map(poolId->iccid) }
    this.outages = new Map(); // id -> { id, store, begin, state: active|restored, restoredAt, replies: [] }
    this.requests = new Map(); // id -> connection request
    this.allocations = new Map(); // id -> allocation
    this.activations = new Map(); // id -> network activation record
    this.usage = new Map(); // `${activation}:${source}` -> latest revision row
    this.events = []; // 网络方/内部事件流水
    this.counters = new Map();
  }

  nextId(prefix) {
    const n = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, n);
    return `${prefix}-${String(n).padStart(4, '0')}`;
  }

  logEvent(kind, payload) {
    const event = { id: this.nextId('evt'), kind, at: new Date().toISOString(), payload };
    this.events.push(event);
    return event;
  }

  getPool(id) { return this.pools.get(id); }
  getStore(id) { return this.stores.get(id); }
  getDevice(id) { return this.devices.get(id); }
  getOutage(id) { return this.outages.get(id); }
  getRequest(id) { return this.requests.get(id); }
  getAllocation(id) { return this.allocations.get(id); }
  getActivation(id) { return this.activations.get(id); }

  listPools() { return [...this.pools.values()]; }
  listStores() { return [...this.stores.values()]; }
  listDevices() { return [...this.devices.values()]; }
  listOutages() { return [...this.outages.values()]; }
  listRequests() { return [...this.requests.values()]; }
  listAllocations() { return [...this.allocations.values()]; }
  listActivations() { return [...this.activations.values()]; }

  /** 同一 activation+source 只保留最新 rev（全量替换该笔用量）。 */
  upsertUsage(row) {
    const key = `${row.activation}:${row.source}`;
    const existing = this.usage.get(key);
    if (existing && existing.rev >= row.rev) return { stale: true, existing };
    this.usage.set(key, row);
    return { stale: false, previous: existing, row };
  }

  usageFor(activationId) {
    return [...this.usage.values()].filter((row) => row.activation === activationId);
  }

  /** 从联调资料装载历史基线（草案、用量、回报等只进不改）。 */
  async seedFrom(recordsPath) {
    const data = JSON.parse(await readFile(recordsPath, 'utf8'));
    for (const pool of data.pools ?? []) {
      this.pools.set(pool.id, {
        id: pool.id,
        totalMb: pool.totalMb,
        reservedMb: new Map(Object.entries(pool.reservedMb ?? {})),
        frozen: false,
      });
    }
    for (const store of data.stores ?? []) {
      this.stores.set(store.id, { id: store.id, region: store.region });
    }
    for (const device of data.devices ?? []) {
      this.devices.set(device.id, {
        id: device.id,
        store: device.store,
        critical: device.critical,
        minimumMb: device.minimumMb,
        cards: new Map(Object.entries(device.cards ?? {})),
      });
    }
    for (const outage of data.outages ?? []) {
      this.outages.set(outage.id, {
        id: outage.id,
        store: outage.store,
        begin: outage.begin,
        state: 'active',
        restoredAt: null,
        replies: [],
      });
    }
    // 先应用停障/复报，决定中断轮次状态。
    const replies = [...(data.outageReplies ?? [])].sort((a, b) => a.at.localeCompare(b.at));
    for (const reply of replies) {
      const outage = this.outages.get(reply.outage);
      if (!outage) continue;
      outage.replies.push({ id: reply.id, kind: reply.kind, at: reply.at });
      if (reply.kind === 'restored') {
        outage.state = 'restored';
        outage.restoredAt = reply.at;
      } else if (reply.kind === 'interrupted') {
        outage.state = 'active';
        outage.restoredAt = null;
      }
    }
    // 历史草案与网络开通记录。
    for (const allocation of data.allocations ?? []) {
      const outage = this.outages.get(allocation.outage);
      const device = this.devices.get(allocation.device);
      const card = device?.cards.get(allocation.pool) ?? null;
      this.allocations.set(allocation.id, {
        id: allocation.id,
        outage: allocation.outage,
        device: allocation.device,
        pool: allocation.pool,
        mb: allocation.mb,
        state: outage?.state === 'restored' ? 'released' : 'active',
        createdAt: outage?.begin ?? new Date().toISOString(),
        createdBy: 'seed',
        activationId: allocation.activation ?? null,
        permit: outage?.state !== 'restored',
        note: '资料草案',
      });
      if (allocation.activation) {
        const applied = (data.usage ?? []).some((row) => row.activation === allocation.activation);
        this.activations.set(allocation.activation, {
          id: allocation.activation,
          kind: 'enable',
          pool: allocation.pool,
          card,
          allocation: allocation.id,
          target: null,
          mb: allocation.mb,
          state: applied ? 'applied' : 'accepted',
          effectiveAt: applied ? outage?.begin ?? null : null,
          requestedAt: outage?.begin ?? new Date().toISOString(),
          final: false,
          origin: 'seed',
        });
      }
    }
    // 历史用量（同 source 保留最高 rev）。
    for (const row of [...(data.usage ?? [])].sort((a, b) => a.rev - b.rev)) {
      this.upsertUsage({ ...row });
    }
    return this;
  }
}

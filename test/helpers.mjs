import { DomainService } from '../src/domain.mjs';
import { Store } from '../src/store.mjs';

export class FakeNetwork {
  constructor() {
    this.calls = [];
    this.queued = new Map(); // id -> array of results
    this.records = new Map();
  }

  /** 为某个开通编号排队后续 PUT 结果：{ drop:true } | { body:{state,...} } */
  queue(id, result) {
    if (!this.queued.has(id)) this.queued.set(id, []);
    this.queued.get(id).push(result);
  }

  async putActivation(record) {
    this.calls.push({ ...record });
    this.records.set(record.id, { ...record });
    const list = this.queued.get(record.id);
    const preset = list && list.length > 0 ? list.shift() : null;
    if (preset?.drop) {
      const error = new Error('socket hang up');
      error.name = 'FetchError';
      throw error;
    }
    if (preset) return { transport: 'online', ok: true, status: 200, body: preset.body };
    // 默认：受理但未生效
    return { transport: 'online', ok: true, status: 200, body: { id: record.id, state: 'accepted' } };
  }

  async queryActivation(id) {
    const list = this.queued.get(id);
    const preset = list && list.length > 0 ? list.shift() : null;
    if (preset?.drop) {
      const error = new Error('timeout');
      error.name = 'FetchError';
      throw error;
    }
    if (preset) return { transport: 'online', ok: true, status: preset.status ?? 200, body: preset.body };
    const record = this.records.get(id);
    if (!record) return { transport: 'online', ok: false, status: 404, body: null };
    return { transport: 'online', ok: true, status: 200, body: { id, state: 'accepted' } };
  }
}

export const fixedClock = (start = '2027-03-02T00:00:00Z') => {
  let current = new Date(start);
  return {
    now: () => current,
    advance(minutes) { current = new Date(current.getTime() + minutes * 60000); },
    set(iso) { current = new Date(iso); },
  };
};

export async function buildHarness({ seed = false, dataPath } = {}) {
  const clock = fixedClock();
  const network = new FakeNetwork();
  const store = new Store();
  if (seed) await store.seedFrom(dataPath ?? new URL('../data/records.json', import.meta.url));
  const service = new DomainService(store, { network, now: clock.now });
  return { clock, network, store, service };
}

export const ACTORS = {
  hq: { role: 'hq' },
  ops: { role: 'ops' },
  storeK: { role: 'store', store: 'store-k' },
  storeQ: { role: 'store', store: 'store-q' },
};

export const storeActor = (store) => ({ role: 'store', store });

/** 标准两运营商、两门店（同区，触发并发故障预留）+ 设备的最小资料。 */
export function seedBasicTopology(service) {
  service.addPool(ACTORS.hq, { id: 'carrier-a', totalMb: 1000, reservedMb: { east: 300 } });
  service.addPool(ACTORS.hq, { id: 'carrier-b', totalMb: 800, reservedMb: {} });
  service.addStore(ACTORS.hq, { id: 's1', region: 'east' });
  service.addStore(ACTORS.hq, { id: 's2', region: 'east' });
  service.addDevice(ACTORS.hq, {
    id: 'd1', store: 's1', critical: true, minimumMb: 200,
    cards: { 'carrier-a': 'ic-a1', 'carrier-b': 'ic-b1' },
  });
  service.addDevice(ACTORS.hq, {
    id: 'd2', store: 's2', critical: false, minimumMb: 200,
    cards: { 'carrier-a': 'ic-a2' },
  });
}

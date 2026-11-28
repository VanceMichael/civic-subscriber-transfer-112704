/**
 * 流量包台账：每个运营商的包独立核算。
 * 包内再按地区预留桶 + 共享桶拆分；某张卡只消耗它所属的包。
 *
 * 口径：
 *  - used        已确认的实际用量（同一 source 以最高 rev 全量替换）
 *  - held        尚未释放的承诺量（含在途/已生效/停用未结，双卡切换期间两份都在计费）
 *  - inFlight    held 中网络侧还没有生效确认的部分（处理中）
 *  - free        桶总量 - used - held（未知用量按承诺余额守住，不当作 0）
 *  - reallocatable 已停用但还没释放/或停用已结等待回收的可重新调度量
 */
const OPEN_STATES = new Set([
  'queued', 'activating', 'active', 'stopping', 'pending_stop', 'unavailable',
]);
const HELD_STATES = new Set(['activating', 'active', 'stopping', 'pending_stop']);
const IN_FLIGHT_STATES = new Set(['activating', 'pending_stop']);

export class Ledger {
  constructor(store) {
    this.store = store;
  }

  /** 一个包下所有未终结的分配。 */
  openAllocations(poolId) {
    return this.store.listAllocations().filter(
      (allocation) => allocation.pool === poolId && OPEN_STATES.has(allocation.state));
  }

  /** 已确认用量（同 activation+source 只算最新 rev；更正可能为负向回冲）。 */
  usedMb(poolId) {
    let total = 0;
    for (const row of this.store.usage.values()) {
      if (row.pool === poolId) total += row.mb;
    }
    return total;
  }

  usageByActivation(poolId) {
    const map = new Map();
    for (const row of this.store.usage.values()) {
      if (row.pool !== poolId) continue;
      map.set(row.activation, (map.get(row.activation) ?? 0) + row.mb);
    }
    return map;
  }

  /**
   * 排队申报预占（尚无分配，按共享口径预占）。
   * 只有明确指定了运营商偏好的申报才预占该包；无偏好的多卡申报由调度原子出票，
   * 避免把同一申报在多个包上重复预占。unavailable 不预占，容量变化时再复活。
   * excludeId 用于排除正在出票的申报自身，防止自己挡住自己。
   */
  queuedReservations(poolId, excludeId = null) {
    return this.store.listRequests()
      .filter((request) => request.state === 'queued' && request.preferredPool === poolId)
      .filter((request) => request.id !== excludeId)
      .reduce((sum, request) => sum + request.mb, 0);
  }

  /** 计算包及各桶视图。excludeRequestId 用于调度时排除出票申报自身。 */
  poolView(poolId, excludeRequestId = null) {
    const pool = this.store.getPool(poolId);
    if (!pool) return null;
    const open = this.openAllocations(poolId);
    const used = this.usedMb(poolId);
    const usageByActivation = this.usageByActivation(poolId);
    const queuedReservation = this.queuedReservations(poolId, excludeRequestId);

    // 用量按产生它的分配归因到桶；已释放/已撤回分配的历史用量也要计入，
    // 否则各桶之和会与包级口径对不上。找不到归属的（极旧数据）落到共享桶。
    const allocationByActivation = new Map();
    for (const allocation of this.store.listAllocations()) {
      if (allocation.pool !== poolId) continue;
      if (allocation.activationId) allocationByActivation.set(allocation.activationId, allocation);
      if (allocation.oldActivationId) allocationByActivation.set(allocation.oldActivationId, allocation);
    }
    const usedByBucket = new Map();
    for (const [activationId, mb] of usageByActivation) {
      const region = allocationByActivation.get(activationId)?.reserveRegion ?? null;
      usedByBucket.set(region, (usedByBucket.get(region) ?? 0) + mb);
    }

    const buckets = [];
    let heldTotal = 0;
    let inFlightTotal = 0;
    let reallocatableTotal = 0;

    const pushBucket = (region, capacity) => {
      const rows = region === null
        ? open.filter((row) => !row.reserveRegion)
        : open.filter((row) => row.reserveRegion === region);
      let held = 0;
      let inFlight = 0;
      let reallocatable = 0;
      for (const allocation of rows) {
        if (!HELD_STATES.has(allocation.state)) continue;
        held += allocation.mb;
        if (IN_FLIGHT_STATES.has(allocation.state)) inFlight += allocation.mb;
        if (allocation.state === 'stopping' || allocation.state === 'pending_stop') {
          reallocatable += allocation.mb;
        }
      }
      const bucketUsed = usedByBucket.get(region) ?? 0;
      // 排队预占统一落在共享桶（预留资格在真正出票时再判定）。
      const bucketQueued = region === null ? queuedReservation : 0;
      heldTotal += held;
      inFlightTotal += inFlight;
      reallocatableTotal += reallocatable;
      buckets.push({
        bucket: region === null ? 'shared' : `reserve:${region}`,
        region,
        capacityMb: capacity,
        usedMb: bucketUsed,
        heldMb: held,
        queuedReservationMb: bucketQueued,
        inFlightMb: inFlight,
        reallocatableMb: reallocatable,
        freeMb: capacity - bucketUsed - held - bucketQueued,
      });
    };

    let reservedTotal = 0;
    for (const [region, mb] of pool.reservedMb) {
      reservedTotal += mb;
      pushBucket(region, mb);
    }
    pushBucket(null, pool.totalMb - reservedTotal);

    const free = pool.totalMb - used - heldTotal - queuedReservation;
    return {
      pool: poolId,
      totalMb: pool.totalMb,
      usedMb: used,
      heldMb: heldTotal,
      queuedReservationMb: queuedReservation,
      inFlightMb: inFlightTotal,
      reallocatableMb: reallocatableTotal,
      freeMb: free,
      frozen: pool.frozen,
      buckets,
    };
  }

  /** 全量台账（总部按包看已用、在途和可重新分配的量）。 */
  allPools() {
    return this.store.listPools().map((pool) => this.poolView(pool.id));
  }

  /**
   * 判断某包某桶当前可用空间能否满足一笔申请。
   * region 非空时只看该地区预留桶；为空时看共享桶。
   * 包一旦因超额被冻结，停止新分配。
   */
  available(poolId, region, needMb, excludeRequestId = null) {
    const pool = this.store.getPool(poolId);
    if (!pool) return { ok: false, reason: 'unknown_pool' };
    if (pool.frozen) return { ok: false, reason: 'pool_frozen', frozen: pool.frozen };
    const view = this.poolView(poolId, excludeRequestId);
    const bucket = region === null
      ? view.buckets.find((row) => row.region === null)
      : view.buckets.find((row) => row.region === region);
    if (!bucket) return { ok: false, reason: 'no_reserve_bucket' };
    if (bucket.freeMb < needMb) {
      return { ok: false, reason: 'insufficient', freeMb: bucket.freeMb, bucket: bucket.bucket };
    }
    return { ok: true, freeMb: bucket.freeMb, bucket: bucket.bucket };
  }
}

export { OPEN_STATES, HELD_STATES, IN_FLIGHT_STATES };

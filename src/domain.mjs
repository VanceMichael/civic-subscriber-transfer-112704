import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from './errors.mjs';
import { Ledger } from './ledger.mjs';

const ROLES = new Set(['store', 'ops', 'hq']);

/**
 * 备用连接领域服务。
 * 不变量：
 *  1. 每张卡只消耗它对应运营商的包；包之间额度独立。
 *  2. 一台设备同时只有一份有效连接许可（permit），切换期网络侧可短暂存在两份开通记录。
 *  3. 未确认停用/未到最终用量的承诺量继续占用包余额，未知用量不当作 0。
 *  4. 许可/停用都按开通编号跟踪，迟到结果只影响它自己那轮分配，不能恢复旧许可。
 */
export class DomainService {
  constructor(store, { network = null, now = () => new Date() } = {}) {
    this.store = store;
    this.ledger = new Ledger(store);
    this.network = network;
    this.now = now;
    this.idempotency = new Map();
    this.#needsSchedule = false;
  }

  #needsSchedule;

  #iso() { return this.now().toISOString(); }

  #require(actor, roles) {
    if (!actor || !ROLES.has(actor.role)) throw new ApiError(401, 'unauthorized', '缺少或无效的 x-actor 身份');
    if (roles && !roles.includes(actor.role)) throw forbidden();
    return actor;
  }

  #assertStoreAccess(actor, storeId) {
    if (actor.role === 'store' && actor.store !== storeId) {
      throw forbidden('店长只能查看本门店');
    }
  }

  #getDeviceOr404(deviceId) {
    const device = this.store.getDevice(deviceId);
    if (!device) throw notFound('设备不存在', { device: deviceId });
    return device;
  }

  #getOutageOr404(outageId) {
    const outage = this.store.getOutage(outageId);
    if (!outage) throw notFound('中断轮次不存在', { outage: outageId });
    return outage;
  }

  // ---------------------------------------------------------------- 中断轮次

  /** 门店报中断（新一轮）或复报。 */
  async reportOutage(actor, body) {
    this.#require(actor, ['store', 'ops', 'hq']);
    const storeId = body.store ?? actor.store;
    if (!storeId) throw badRequest('缺少 store');
    const store = this.store.getStore(storeId);
    if (!store) throw notFound('门店不存在', { store: storeId });
    this.#assertStoreAccess(actor, storeId);
    const outageId = body.outage ?? this.store.nextId('drop');
    if (this.store.getOutage(outageId)) {
      const outage = this.store.getOutage(outageId);
      outage.replies.push({ id: this.store.nextId('reply'), kind: 'interrupted', at: body.at ?? this.#iso() });
      outage.state = 'active';
      outage.restoredAt = null;
      return outage;
    }
    const outage = {
      id: outageId,
      store: storeId,
      begin: body.at ?? this.#iso(),
      state: 'active',
      restoredAt: null,
      replies: [{ id: this.store.nextId('reply'), kind: 'interrupted', at: body.at ?? this.#iso() }],
    };
    this.store.outages.set(outageId, outage);
    this.store.logEvent('outage.reported', { outage: outageId, store: storeId });
    // 新轮次可能让地区预留满足并发故障条件。
    await this.#schedule();
    return outage;
  }

  /** 店长报恢复：不停任何已确认许可，只发起停用并继续守住容量。 */
  async reportRestored(actor, body) {
    this.#require(actor, ['store', 'ops', 'hq']);
    const outage = this.#getOutageOr404(body.outage);
    this.#assertStoreAccess(actor, outage.store);
    const at = body.at ?? this.#iso();
    outage.replies.push({ id: this.store.nextId('reply'), kind: 'restored', at });
    outage.state = 'restored';
    outage.restoredAt = at;

    for (const request of this.store.listRequests()) {
      if (request.outage !== outage.id) continue;
      if (['queued', 'unavailable'].includes(request.state)) {
        request.state = 'expired';
        request.closedReason = 'outage_restored';
      }
    }
    for (const allocation of this.store.listAllocations()) {
      if (allocation.outage !== outage.id) continue;
      if (['queued', 'activating', 'active'].includes(allocation.state)) {
        await this.#windDown(allocation, 'outage_restored');
      }
    }
    this.store.logEvent('outage.restored', { outage: outage.id, at });
    return outage;
  }

  /** 停用一份分配：提交 disable，容量继续守住直到停用确认+最终用量。 */
  async #windDown(allocation, reason) {
    if (!allocation.activationId) {
      allocation.state = 'withdrawn';
      allocation.closedReason = reason;
      return;
    }
    const enable = this.store.getActivation(allocation.activationId);
    let disable = this.store.listActivations().find(
      (record) => record.kind === 'disable' && record.target === allocation.activationId);
    if (!disable) {
      disable = {
        id: this.store.nextId('stop'),
        kind: 'disable',
        pool: allocation.pool,
        card: enable?.card ?? null,
        allocation: allocation.id,
        target: allocation.activationId,
        mb: allocation.mb,
        state: 'submitted',
        effectiveAt: null,
        requestedAt: this.#iso(),
        final: false,
      };
      this.store.activations.set(disable.id, disable);
      await this.#putNetwork(disable);
    }
    allocation.permit = false;
    allocation.state = enable && enable.state === 'applied' ? 'stopping' : 'pending_stop';
    allocation.closedReason = reason;
  }

  // ----------------------------------------------------------- 临时连接申报

  /** 运维申报设备需要临时连接。 */
  async createConnectionRequest(actor, body) {
    this.#require(actor, ['ops', 'hq']);
    const device = this.#getDeviceOr404(body.device);
    const outage = this.#getOutageOr404(body.outage);
    if (outage.store !== device.store) throw badRequest('设备与中断轮次不属于同一门店');
    if (outage.state !== 'active') throw conflict('该中断轮次已恢复，不能再申报', { outage: outage.id });
    if (!body.purpose || typeof body.purpose !== 'string') throw badRequest('缺少业务用途 purpose');
    const minimumMb = device.minimumMb;
    const mb = Math.max(Number(body.mb ?? minimumMb), minimumMb);
    if (!Number.isInteger(mb) || mb <= 0) throw badRequest('mb 必须为正整数（MB）');
    if (body.expectedEndAt && Number.isNaN(Date.parse(body.expectedEndAt))) {
      throw badRequest('expectedEndAt 不是有效时间');
    }
    const clash = this.store.listRequests().find((request) =>
      request.device === device.id &&
      request.outage === outage.id &&
      ['queued', 'processing', 'active'].includes(request.state));
    if (clash) throw conflict('该设备本轮中断已有在途申报，请用换卡接口', { request: clash.id });

    if (body.clientId) {
      const seen = this.idempotency.get(`${actor.role}:${body.clientId}`);
      if (seen) return this.store.getRequest(seen);
    }
    // 同一设备上一轮暂时无法开通的申报，容量变化后直接复活参与竞争，不重复建单。
    const existing = this.store.listRequests().find((request) =>
      request.device === device.id &&
      request.outage === outage.id &&
      request.state === 'unavailable');
    let request;
    if (existing) {
      request = existing;
      request.purpose = body.purpose;
      request.mb = mb;
      request.minimumMb = minimumMb;
      request.preferredPool = body.pool ?? request.preferredPool;
      request.expectedEndAt = body.expectedEndAt ?? request.expectedEndAt;
      request.state = 'queued';
      request.acceptedAt = this.#iso();
      request.unavailableReason = null;
      request.createdBy = actor.role;
    } else {
      request = {
        id: this.store.nextId('req'),
        outage: outage.id,
        device: device.id,
        purpose: body.purpose,
        minimumMb,
        mb,
        critical: device.critical,
        preferredPool: body.pool ?? null,
        expectedEndAt: body.expectedEndAt ?? null,
        state: 'queued',
        acceptedAt: this.#iso(),
        allocationId: null,
        unavailableReason: null,
        createdBy: actor.role,
      };
      this.store.requests.set(request.id, request);
    }
    if (body.clientId) this.idempotency.set(`${actor.role}:${body.clientId}`, request.id);
    this.store.logEvent('request.created', { request: request.id });
    await this.#schedule();
    return this.#requestView(this.store.getRequest(request.id));
  }

  listRequests(actor, { store, outage } = {}) {
    this.#require(actor, ['ops', 'hq', 'store']);
    return this.store.listRequests()
      .filter((request) => {
        if (outage && request.outage !== outage) return false;
        if (store) {
          const outageRow = this.store.getOutage(request.outage);
          if (outageRow?.store !== store) return false;
        }
        if (actor.role === 'store') {
          const outageRow = this.store.getOutage(request.outage);
          return outageRow?.store === actor.store;
        }
        return true;
      })
      .map((request) => this.#requestView(request));
  }

  #requestView(request) {
    const allocation = request.allocationId ? this.store.getAllocation(request.allocationId) : null;
    const activation = allocation?.activationId ? this.store.getActivation(allocation.activationId) : null;
    return {
      ...request,
      networkState: activation?.state ?? null,
      effectiveAt: activation?.effectiveAt ?? null,
      allocation: allocation ? {
        id: allocation.id, pool: allocation.pool, mb: allocation.mb,
        state: allocation.state, permit: allocation.permit,
        reserveRegion: allocation.reserveRegion ?? null,
      } : null,
    };
  }

  // --------------------------------------------------------------- 调度竞争

  /**
   * 排队调度：关键设备优先；同类按已受理时间。
   * 每个运营商的包独立，先试满足并发故障条件的地区预留，再试共享桶。
   * 剩余量低于最小可用量时明确告知暂时无法开通。
   */
  async #schedule() {
    // 容量变化（撤回/释放）后，之前暂时无法开通的申报重新参与竞争，受理时间不重置。
    for (const request of this.store.listRequests()) {
      if (request.state !== 'unavailable') continue;
      const outage = this.store.getOutage(request.outage);
      if (outage?.state === 'active') {
        request.state = 'queued';
        request.unavailableReason = null;
      }
    }
    const queued = this.store.listRequests()
      .filter((request) => request.state === 'queued')
      .sort((a, b) => {
        if (a.critical !== b.critical) return a.critical ? -1 : 1;
        return a.acceptedAt.localeCompare(b.acceptedAt);
      });
    for (const request of queued) {
      const outage = this.store.getOutage(request.outage);
      if (!outage || outage.state !== 'active') {
        request.state = 'expired';
        continue;
      }
      const device = this.store.getDevice(request.device);
      const poolIds = [...device.cards.keys()];
      if (request.preferredPool && poolIds.includes(request.preferredPool)) {
        poolIds.splice(poolIds.indexOf(request.preferredPool), 1);
        poolIds.unshift(request.preferredPool);
      }
      let chosen = null;
      const failures = [];
      for (const poolId of poolIds) {
        const reserveRegion = this.#reserveRegionIfEligible(device, poolId);
        const attempt = this.#tryPickPool(poolId, reserveRegion, request);
        if (attempt.ok) { chosen = { poolId, reserveRegion, mb: attempt.mb }; break; }
        failures.push({ pool: poolId, ...attempt });
      }
      if (!chosen) {
        request.state = 'unavailable';
        const frozen = failures.find((failure) => failure.reason === 'pool_frozen');
        request.unavailableReason = frozen
          ? `流量包 ${frozen.pool} 已停发，其余卡余量不足`
          : '所有可用卡的流量包剩余量均低于最小可用量';
        this.store.logEvent('request.unavailable', { request: request.id, reason: request.unavailableReason, failures });
        continue;
      }
      await this.#issueAllocation(request, chosen.poolId, chosen.mb, chosen.reserveRegion, 'scheduler');
    }
  }

  #tryPickPool(poolId, reserveRegion, request) {
    const need = request.mb;
    const minimum = request.minimumMb;
    const check = this.ledger.available(poolId, reserveRegion, Math.min(need, minimum), request.id);
    if (!check.ok) return check;
    const free = check.freeMb;
    if (free < minimum) return { ok: false, reason: 'below_minimum', freeMb: free, minimumMb: minimum };
    return { ok: true, mb: Math.min(free, need) };
  }

  /** 地区预留只用于该区并发故障（>=2 间门店在中断）的关键设备。 */
  #reserveRegionIfEligible(device, poolId) {
    if (!device.critical) return null;
    const store = this.store.getStore(device.store);
    const pool = this.store.getPool(poolId);
    if (!pool.reservedMb.has(store.region)) return null;
    const concurrent = this.store.listOutages().filter((outage) => {
      if (outage.state !== 'active') return false;
      return this.store.getStore(outage.store)?.region === store.region;
    }).length;
    return concurrent >= 2 ? store.region : null;
  }

  async #issueAllocation(request, poolId, mb, reserveRegion, source) {
    const device = this.store.getDevice(request.device);
    const card = device.cards.get(poolId);
    const allocation = {
      id: this.store.nextId('amount'),
      outage: request.outage,
      device: device.id,
      pool: poolId,
      mb,
      state: 'activating',
      createdAt: this.#iso(),
      createdBy: source,
      activationId: null,
      oldActivationId: null,
      permit: false,
      reserveRegion: reserveRegion ?? null,
      settled: false,
      closedReason: null,
      note: mb < request.mb ? `共享余量仅够部分分配（${mb}/${request.mb} MB）` : null,
    };
    this.store.allocations.set(allocation.id, allocation);
    const activation = {
      id: this.store.nextId(`act-${poolId}`),
      kind: 'enable',
      pool: poolId,
      card,
      allocation: allocation.id,
      target: null,
      mb,
      state: 'submitted',
      effectiveAt: null,
      requestedAt: this.#iso(),
      final: false,
    };
    this.store.activations.set(activation.id, activation);
    allocation.activationId = activation.id;
    request.allocationId = allocation.id;
    request.state = 'processing';
    const result = await this.#putNetwork(activation);
    if (result.transport === 'online' && result.ok && result.body) {
      await this.#applyActivationBody(activation, result.body);
    }
    this.store.logEvent('allocation.created', {
      allocation: allocation.id, request: request.id, pool: poolId, mb, reserveRegion: reserveRegion ?? null,
    });
    return allocation;
  }

  async #putNetwork(record) {
    if (!this.network) return { transport: 'offline', ok: false, status: 0, body: null, error: 'no_network' };
    return this.network.putActivation(record);
  }

  // ------------------------------------------------------------- 总部直接分配

  /** 总部绕过排队直接指定包分配（仍受余额/最小可用量/预留资格约束）。 */
  async hqAllocate(actor, body) {
    this.#require(actor, ['hq']);
    const device = this.#getDeviceOr404(body.device);
    const outage = this.#getOutageOr404(body.outage);
    if (outage.store !== device.store) throw badRequest('设备与中断轮次不属于同一门店');
    if (outage.state !== 'active') throw conflict('该中断轮次已恢复');
    const poolId = body.pool;
    if (!device.cards.has(poolId)) throw unprocessable('该设备没有此运营商的卡', { pool: poolId });
    const mb = Number(body.mb);
    if (!Number.isInteger(mb) || mb < device.minimumMb) {
      throw unprocessable('分配量必须为不低于最小可用量的整数 MB', { minimumMb: device.minimumMb });
    }
    let reserveRegion = null;
    if (body.reserveRegion) {
      reserveRegion = this.#reserveRegionIfEligible(device, poolId);
      if (reserveRegion !== body.reserveRegion) {
        throw unprocessable('不满足地区预留条件（需关键设备且该区并发故障）', { reserveRegion: body.reserveRegion });
      }
    }
    const check = this.ledger.available(poolId, reserveRegion, mb);
    if (!check.ok) {
      throw unprocessable('当前流量包无法承诺该分配', check);
    }
    const request = {
      id: this.store.nextId('req'),
      outage: outage.id, device: device.id,
      purpose: body.purpose ?? '总部直接分配',
      minimumMb: device.minimumMb, mb, critical: device.critical,
      preferredPool: poolId, expectedEndAt: body.expectedEndAt ?? null,
      state: 'queued', acceptedAt: this.#iso(), allocationId: null,
      unavailableReason: null, createdBy: 'hq',
    };
    this.store.requests.set(request.id, request);
    const allocation = await this.#issueAllocation(request, poolId, mb, reserveRegion, 'hq');
    return this.#requestView(this.store.getRequest(request.id));
  }

  /** 撤回尚未开通的分配；不得影响其他门店已确认可用的设备。 */
  async withdrawAllocation(actor, allocationId) {
    this.#require(actor, ['hq']);
    const allocation = this.store.getAllocation(allocationId);
    if (!allocation) throw notFound('分配不存在', { allocation: allocationId });
    const activation = allocation.activationId ? this.store.getActivation(allocation.activationId) : null;
    if (allocation.state === 'active' || activation?.state === 'applied') {
      throw conflict('已开通生效的分配不能撤回，只能走停用/恢复流程', { allocation: allocationId });
    }
    if (!['activating', 'queued'].includes(allocation.state)) {
      throw conflict('该分配已终结，无需撤回', { state: allocation.state });
    }
    if (activation && ['submitted', 'accepted'].includes(activation.state)) {
      // 主动追办停用，避免网络侧随后受理成功却无人收尾。
      const disable = {
        id: this.store.nextId('stop'), kind: 'disable', pool: allocation.pool,
        card: activation.card, allocation: allocation.id, target: activation.id,
        mb: allocation.mb, state: 'submitted', effectiveAt: null,
        requestedAt: this.#iso(), final: false,
      };
      this.store.activations.set(disable.id, disable);
      await this.#putNetwork(disable);
    }
    allocation.state = 'withdrawn';
    allocation.permit = false;
    allocation.closedReason = 'hq_withdrawn';
    const request = this.store.listRequests().find((row) => row.allocationId === allocation.id);
    if (request) { request.state = 'withdrawn'; request.unavailableReason = '总部撤回'; }
    this.store.logEvent('allocation.withdrawn', { allocation: allocationId });
    // 撤回释放出的空间可服务排队申请。
    await this.#schedule();
    return allocation;
  }

  // ----------------------------------------------------------------- 双卡切换

  /**
   * 改用另一张卡（另一运营商的包）。
   * 新卡开通与旧卡停用并行提交：网络侧允许短暂两份开通记录，
   * 但设备许可在新卡生效前仍属旧卡，生效后才转移；旧卡未确认关闭前继续计费占额。
   */
  async switchCard(actor, body) {
    this.#require(actor, ['ops', 'hq']);
    const device = this.#getDeviceOr404(body.device);
    const outage = this.#getOutageOr404(body.outage);
    if (outage.state !== 'active') throw conflict('该中断轮次已恢复');
    const targetPool = body.pool;
    if (!device.cards.has(targetPool)) {
      throw unprocessable('该设备没有此运营商的卡，无法更换', { pool: targetPool });
    }
    const oldAllocation = this.store.listAllocations().find((allocation) =>
      allocation.device === device.id &&
      allocation.outage === outage.id &&
      ['activating', 'active'].includes(allocation.state));
    if (!oldAllocation) throw conflict('该设备本轮没有可切换的在途分配');
    if (oldAllocation.pool === targetPool) throw badRequest('目标运营商与当前卡相同');

    const mb = Math.max(Number(body.mb ?? oldAllocation.mb), device.minimumMb);
    const reserveRegion = this.#reserveRegionIfEligible(device, targetPool);
    const check = this.ledger.available(targetPool, reserveRegion, mb);
    if (!check.ok) throw unprocessable('目标流量包无法承诺换卡分配', check);

    const request = {
      id: this.store.nextId('req'), outage: outage.id, device: device.id,
      purpose: body.purpose ?? '更换运营商卡', minimumMb: device.minimumMb, mb,
      critical: device.critical, preferredPool: targetPool,
      expectedEndAt: body.expectedEndAt ?? null, state: 'queued',
      acceptedAt: this.#iso(), allocationId: null,
      unavailableReason: null, createdBy: actor.role, switchFrom: oldAllocation.id,
    };
    this.store.requests.set(request.id, request);
    const newAllocation = await this.#issueAllocation(request, targetPool, mb, reserveRegion, 'card_switch');
    newAllocation.oldActivationId = oldAllocation.activationId;

    // 并行追办旧卡停用；许可暂不转移，等新卡 applied。
    if (oldAllocation.activationId) {
      const oldEnable = this.store.getActivation(oldAllocation.activationId);
      const disable = {
        id: this.store.nextId('stop'), kind: 'disable', pool: oldAllocation.pool,
        card: oldEnable?.card ?? null, allocation: oldAllocation.id,
        target: oldAllocation.activationId, mb: oldAllocation.mb,
        state: 'submitted', effectiveAt: null, requestedAt: this.#iso(), final: false,
      };
      this.store.activations.set(disable.id, disable);
      await this.#putNetwork(disable);
      oldAllocation.state = oldEnable?.state === 'applied' ? 'stopping' : 'pending_stop';
    }
    this.store.logEvent('card.switch_started', {
      device: device.id, from: oldAllocation.pool, to: targetPool,
      oldActivation: oldAllocation.activationId, newActivation: newAllocation.activationId,
    });
    return this.#requestView(this.store.getRequest(request.id));
  }

  // ------------------------------------------------------------- 网络方结果回传

  /** 处理 PUT 同步响应（含断线后保留 submitted 的情形由调用方保证不走到这里）。 */
  #applyActivationBody(activation, body) {
    if (body.state === 'accepted') {
      activation.state = 'accepted';
      return;
    }
    if (body.state === 'rejected') {
      this.#applyRejected(activation);
      return;
    }
    if (body.state === 'applied') {
      if (activation.kind === 'enable') return this.#applyEnable(activation, body);
      return this.#applyDisable(activation, body);
    }
  }

  /** 异步事件 / GET 轮询结果入口。 */
  async ingestNetworkEvent(actor, body) {
    this.#require(actor, ['ops', 'hq']);
    if (!body?.id) throw badRequest('缺少开通编号 id');
    const activation = this.store.getActivation(body.id);
    if (!activation) throw notFound('未知开通编号，事件无法受理', { activation: body.id });
    if (body.state === 'applied') {
      activation.effectiveAt = body.effectiveAt ?? activation.effectiveAt ?? this.#iso();
      if (activation.kind === 'enable') await this.#applyEnable(activation, body);
      else await this.#applyDisable(activation, body);
    } else if (body.state === 'rejected') {
      this.#applyRejected(activation);
    } else if (body.state === 'accepted') {
      if (activation.state === 'submitted') activation.state = 'accepted';
    } else {
      throw badRequest('state 必须为 accepted、applied 或 rejected');
    }
    if (typeof body.usageMb === 'number') {
      this.#ingestUsageRow({
        activation: activation.id, pool: activation.pool,
        source: `event:${activation.id}`, rev: (this.#maxRev(activation.id, `event:${activation.id}`) + 1),
        mb: body.usageMb, final: true,
      });
    }
    this.store.logEvent('network.event', { activation: activation.id, state: body.state });
    await this.#flushSchedule();
    return this.store.getActivation(body.id);
  }

  /** GET 轮询：PUT 断线后用它确认真实状态。 */
  async pollActivation(actor, activationId) {
    this.#require(actor, ['ops', 'hq']);
    const activation = this.store.getActivation(activationId);
    if (!activation) throw notFound('开通编号不存在', { activation: activationId });
    if (!this.network) return activation;
    const result = await this.network.queryActivation(activationId);
    if (result.transport === 'online' && result.status === 404) {
      throw notFound('网络方返回 404', { activation: activationId });
    }
    if (result.transport === 'online' && result.ok && result.body) {
      await this.#applyActivationBody(activation, result.body);
      if (typeof result.body.usageMb === 'number') {
        this.#ingestUsageRow({
          activation: activationId, pool: activation.pool,
          source: `poll:${activationId}`,
          rev: this.#maxRev(activationId, `poll:${activationId}`) + 1,
          mb: result.body.usageMb, final: true,
        });
      }
    }
    await this.#flushSchedule();
    return this.store.getActivation(activationId);
  }

  #maxRev(activationId, source) {
    let max = 0;
    for (const row of this.store.usage.values()) {
      if (row.activation === activationId && row.source === source && row.rev > max) max = row.rev;
    }
    return max;
  }

  #applyRejected(activation) {
    activation.state = 'rejected';
    if (activation.kind === 'enable') {
      const allocation = this.store.getAllocation(activation.allocation);
      if (allocation && ['activating', 'queued'].includes(allocation.state)) {
        allocation.state = 'rejected';
        allocation.permit = false;
        const request = this.store.listRequests().find((row) => row.allocationId === allocation.id);
        if (request) {
          request.state = 'unavailable';
          request.unavailableReason = '网络方拒绝开通';
        }
      }
    }
  }

  /**
   * 开通生效。关键守卫：
   *  - 已撤回/过期/释放的开通迟到成功：不恢复设备许可，转为待停用并自动追办 stop。
   *  - 双卡切换：新卡生效时收回旧卡许可，但旧卡停用结果未明前两份记录都计费。
   */
  async #applyEnable(activation, body) {
    activation.state = 'applied';
    activation.effectiveAt = body.effectiveAt ?? activation.effectiveAt ?? this.#iso();
    const allocation = this.store.getAllocation(activation.allocation);
    if (!allocation) return;

    if (['withdrawn', 'expired', 'released', 'rejected'].includes(allocation.state)) {
      this.store.logEvent('activation.late_success', {
        activation: activation.id, allocation: allocation.id, priorState: allocation.state,
      });
      allocation.state = 'pending_stop';
      allocation.permit = false;
      const disable = {
        id: this.store.nextId('stop'), kind: 'disable', pool: activation.pool,
        card: activation.card, allocation: allocation.id, target: activation.id,
        mb: allocation.mb, state: 'submitted', effectiveAt: null,
        requestedAt: this.#iso(), final: false,
      };
      this.store.activations.set(disable.id, disable);
      await this.#putNetwork(disable);
      return;
    }

    // 一台设备只保留一份有效许可：收回同设备其他许可。
    for (const other of this.store.listAllocations()) {
      if (other.device === allocation.device && other.id !== allocation.id && other.permit) {
        other.permit = false;
      }
    }
    allocation.state = 'active';
    allocation.permit = true;
    const request = this.store.listRequests().find((row) => row.allocationId === allocation.id);
    if (request) request.state = 'active';
    this.store.logEvent('permit.granted', { allocation: allocation.id, activation: activation.id });
  }

  /** 停用生效：确认停用后进入待最终用量，许可绝不回流。 */
  async #applyDisable(activation, body) {
    activation.state = 'applied';
    activation.effectiveAt = body.effectiveAt ?? activation.effectiveAt ?? this.#iso();
    const target = activation.target ? this.store.getActivation(activation.target) : null;
    if (target) {
      target.state = 'stopped';
      target.effectiveAt = activation.effectiveAt;
    }
    const allocation = this.store.getAllocation(activation.allocation);
    if (!allocation) return;
    allocation.permit = false;
    if (!['released', 'withdrawn'].includes(allocation.state)) {
      // 停用已确认；最终用量未到前继续守住承诺余额。
      allocation.state = 'pending_stop';
    }
    const request = this.store.listRequests().find((row) => row.allocationId === allocation.id);
    if (request && ['processing', 'active'].includes(request.state)) {
      request.state = 'recovering';
    }
    this.store.logEvent('permit.revoked', { allocation: allocation.id, activation: activation.id });
    this.#settleIfFinalKnown(allocation);
  }

  // -------------------------------------------------------------------- 用量

  /** 运营商按开通编号送回用量或更正（同 source 高 rev 全量替换）。 */
  async reportUsage(actor, body) {
    this.#require(actor, ['ops', 'hq']);
    const activation = this.store.getActivation(body.activation);
    if (!activation) throw notFound('开通编号不存在', { activation: body.activation });
    if (!body.source) throw badRequest('缺少 source（用量报送标识）');
    const rev = Number(body.rev);
    if (!Number.isInteger(rev) || rev < 1) throw badRequest('rev 必须为 >=1 的整数');
    const mb = Number(body.mb);
    if (!Number.isFinite(mb) || mb < 0) throw badRequest('mb 必须为非负数');
    const row = {
      id: this.store.nextId('usage'),
      activation: body.activation,
      pool: activation.pool,
      source: body.source,
      rev,
      mb,
      final: Boolean(body.final),
    };
    const result = this.store.upsertUsage(row);
    if (result.stale) {
      throw conflict('该笔用量已有更高 rev，更正被忽略', { latestRev: result.existing.rev });
    }
    this.store.logEvent('usage.reported', { ...row, replacedRev: result.previous?.rev ?? null });
    if (body.final) {
      const allocation = this.store.getAllocation(activation.allocation);
      if (allocation) this.#settleIfFinalKnown(allocation);
    }
    this.#checkOverdraft(activation.pool);
    // 回收/更正后可能腾出空间，尝试服务排队申请。
    await this.#schedule();
    return this.ledger.poolView(activation.pool);
  }

  #ingestUsageRow(row) {
    const result = this.store.upsertUsage(row);
    if (result.stale) return;
    this.store.logEvent('usage.auto', { ...row });
    const activation = this.store.getActivation(row.activation);
    if (row.final) {
      const allocation = this.store.getAllocation(activation.allocation);
      if (allocation) this.#settleIfFinalKnown(allocation);
    }
    this.#checkOverdraft(row.pool);
  }

  /** 停用已确认且最终用量已到：释放承诺余额（已发生用量永久留在包内）。 */
  #settleIfFinalKnown(allocation) {
    if (allocation.settled) return false;
    const enable = allocation.activationId ? this.store.getActivation(allocation.activationId) : null;
    const stopConfirmed = allocation.state === 'pending_stop' ||
      (enable && this.store.listActivations().some((record) =>
        record.kind === 'disable' && record.target === enable.id && record.state === 'applied'));
    const finalUsageKnown = this.store.usageFor(allocation.activationId).some((row) => row.final);
    if (stopConfirmed && finalUsageKnown) {
      allocation.state = 'released';
      allocation.settled = true;
      allocation.permit = false;
      this.store.logEvent('allocation.released', { allocation: allocation.id });
      this.#needsSchedule = true;
      return true;
    }
    return false;
  }

  /** 内部同步流程结束后统一重跑调度（避免把记账函数全部改成异步）。 */
  async #flushSchedule() {
    let guard = 0;
    while (this.#needsSchedule && guard < 8) {
      this.#needsSchedule = false;
      await this.#schedule();
      guard += 1;
    }
  }

  /** 更正后已超额：停发该包新分配并记录缺口；已用服务不回滚。 */
  #checkOverdraft(poolId) {
    const pool = this.store.getPool(poolId);
    const view = this.ledger.poolView(poolId);
    if (view.usedMb > pool.totalMb) {
      pool.frozen = {
        gapMb: view.usedMb - pool.totalMb,
        usedMb: view.usedMb,
        totalMb: pool.totalMb,
        at: this.#iso(),
        reason: '用量更正导致流量包超额，停发新分配',
      };
      this.store.logEvent('pool.frozen', { pool: poolId, ...pool.frozen });
    }
  }

  // ------------------------------------------------------------- 期望结束时间

  /** 到期清扫：未生效的直接撤回（迟到成功有守卫）；已生效的发起停用。 */
  async sweepExpired(actor) {
    if (actor) this.#require(actor, ['ops', 'hq']);
    const now = this.#iso();
    const swept = [];
    for (const request of this.store.listRequests()) {
      if (!request.expectedEndAt || request.expectedEndAt > now) continue;
      if (['queued', 'unavailable'].includes(request.state)) {
        request.state = 'expired';
        request.closedReason = 'expected_end_passed';
        swept.push({ request: request.id, outcome: 'expired' });
      }
      const allocation = request.allocationId ? this.store.getAllocation(request.allocationId) : null;
      if (allocation && ['activating', 'active'].includes(allocation.state)) {
        if (allocation.state === 'active') {
          await this.#windDown(allocation, 'expected_end_passed');
          swept.push({ allocation: allocation.id, outcome: 'stopping' });
        } else {
          allocation.state = 'expired';
          allocation.permit = false;
          swept.push({ allocation: allocation.id, outcome: 'expired_unopened' });
        }
      }
    }
    await this.#flushSchedule();
    return swept;
  }

  // -------------------------------------------------------------------- 视图

  /** 店长视图：只看本门店每轮中断的可用设备、要换的卡和恢复进度。 */
  storeView(actor, storeId) {
    this.#require(actor, ['store', 'ops', 'hq']);
    const store = this.store.getStore(storeId);
    if (!store) throw notFound('门店不存在', { store: storeId });
    this.#assertStoreAccess(actor, storeId);
    const outages = this.store.listOutages()
      .filter((outage) => outage.store === storeId)
      .sort((a, b) => a.begin.localeCompare(b.begin))
      .map((outage) => {
        const allocations = this.store.listAllocations().filter((row) => row.outage === outage.id);
        const requests = this.store.listRequests().filter((row) => row.outage === outage.id);
        const confirmedDevices = [...new Set(allocations.filter((row) => row.permit).map((row) => row.device))];
        const cardsToReplace = [];
        for (const request of requests) {
          if (request.state === 'unavailable') {
            const device = this.store.getDevice(request.device);
            cardsToReplace.push({
              device: request.device,
              triedPools: [...device.cards.keys()],
              reason: request.unavailableReason,
            });
          }
          if (request.switchFrom) {
            const allocation = request.allocationId ? this.store.getAllocation(request.allocationId) : null;
            if (allocation && !allocation.permit) {
              cardsToReplace.push({
                device: request.device,
                switchingTo: allocation.pool,
                reason: '换卡处理中，新卡尚未生效',
              });
            }
          }
        }
        return {
          outage: outage.id,
          state: outage.state,
          begin: outage.begin,
          restoredAt: outage.restoredAt,
          replies: outage.replies,
          confirmedDevices,
          cardsToReplace,
          recovery: allocations.map((allocation) => {
            const enable = allocation.activationId ? this.store.getActivation(allocation.activationId) : null;
            const stop = this.store.listActivations().find(
              (record) => record.kind === 'disable' && record.target === allocation.activationId);
            return {
              device: allocation.device,
              pool: allocation.pool,
              mb: allocation.mb,
              permit: allocation.permit,
              allocationState: allocation.state,
              enableState: enable?.state ?? null,
              effectiveAt: enable?.effectiveAt ?? null,
              stopState: stop?.state ?? null,
              settled: allocation.settled,
            };
          }),
          requests: requests.map((request) => this.#requestView(request)),
        };
      });
    return { store: storeId, region: store.region, outages };
  }

  /** 总部视图：按包看已用、在途、可重新分配，以及排队和冻结说明。 */
  hqView(actor) {
    this.#require(actor, ['hq', 'ops']);
    return {
      pools: this.ledger.allPools(),
      queue: this.store.listRequests()
        .filter((request) => ['queued', 'unavailable', 'processing'].includes(request.state))
        .map((request) => this.#requestView(request))
        .sort((a, b) => {
          if (a.critical !== b.critical) return a.critical ? -1 : 1;
          return a.acceptedAt.localeCompare(b.acceptedAt);
        }),
    };
  }

  // ------------------------------------------------------------- 资料维护接口

  addPool(actor, body) {
    this.#require(actor, ['hq']);
    if (this.store.getPool(body.id)) throw conflict('流量包已存在', { pool: body.id });
    if (!Number.isInteger(body.totalMb) || body.totalMb <= 0) throw badRequest('totalMb 必须为正整数');
    const reservedMb = new Map();
    let reservedSum = 0;
    for (const [region, mb] of Object.entries(body.reservedMb ?? {})) {
      if (!Number.isInteger(mb) || mb < 0) throw badRequest('预留量必须为非负整数');
      reservedMb.set(region, mb);
      reservedSum += mb;
    }
    if (reservedSum > body.totalMb) throw badRequest('地区预留之和不能超过包总量');
    const pool = { id: body.id, totalMb: body.totalMb, reservedMb, frozen: false };
    this.store.pools.set(pool.id, pool);
    return { ...pool, reservedMb: Object.fromEntries(reservedMb) };
  }

  addStore(actor, body) {
    this.#require(actor, ['hq']);
    if (this.store.getStore(body.id)) throw conflict('门店已存在', { store: body.id });
    if (!body.region) throw badRequest('缺少 region');
    const store = { id: body.id, region: body.region };
    this.store.stores.set(store.id, store);
    return store;
  }

  addDevice(actor, body) {
    this.#require(actor, ['hq']);
    if (this.store.getDevice(body.id)) throw conflict('设备已存在', { device: body.id });
    const store = this.store.getStore(body.store);
    if (!store) throw notFound('门店不存在', { store: body.store });
    if (!Number.isInteger(body.minimumMb) || body.minimumMb <= 0) throw badRequest('minimumMb 必须为正整数');
    const cards = new Map();
    for (const [poolId, iccid] of Object.entries(body.cards ?? {})) {
      if (!this.store.getPool(poolId)) throw badRequest('引用了不存在的流量包', { pool: poolId });
      cards.set(poolId, iccid);
    }
    if (cards.size === 0) throw badRequest('设备至少需要一张卡');
    const device = {
      id: body.id, store: body.store, critical: Boolean(body.critical),
      minimumMb: body.minimumMb, cards,
    };
    this.store.devices.set(device.id, device);
    return { ...device, cards: Object.fromEntries(cards) };
  }
}

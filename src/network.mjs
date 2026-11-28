/**
 * 网络方客户端：对接运营商同一 HTTP 契约（不同运营商各自编号空间）。
 *
 * PUT /activation/{id}  body: { card, operation: enable|disable, allocationMb, target? }
 * GET /activation/{id}  -> { id, state: accepted|applied|rejected, effectiveAt?, usageMb? }
 *
 * 开通请求可能在网络侧受理后断线：PUT 失败只代表"结果未知"，
 * 调用方必须保留 submitted，之后靠 GET 轮询或异步事件确认真实状态。
 */
export class NetworkClient {
  constructor({ baseUrl, fetchImpl = fetch, timeoutMs = 4000 } = {}) {
    this.baseUrl = baseUrl;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async #request(path, options = {}) {
    if (!this.baseUrl) {
      return { transport: 'offline', ok: false, status: 0, body: null, error: 'no_base_url' };
    }
    try {
      const response = await this.fetch(this.baseUrl + path, {
        signal: AbortSignal.timeout(this.timeoutMs),
        ...options,
      });
      const text = await response.text();
      let body = null;
      if (text) {
        try { body = JSON.parse(text); } catch { body = { raw: text }; }
      }
      return { transport: 'online', ok: response.ok, status: response.status, body };
    } catch (error) {
      // 断线/超时：请求可能已被对方受理，不能当作拒绝。
      return { transport: 'offline', ok: false, status: 0, body: null, error: error.name };
    }
  }

  /** 提交开通/停用。返回 transport=offline 时调用方保持 submitted。 */
  putActivation(record) {
    const body = {
      card: record.card,
      operation: record.kind,
      allocationMb: record.mb,
    };
    if (record.kind === 'disable' && record.target) body.target = record.target;
    return this.#request('/activation/' + record.id, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  queryActivation(id) {
    return this.#request('/activation/' + id, { method: 'GET' });
  }
}

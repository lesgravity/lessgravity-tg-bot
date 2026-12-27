/**
 * HTTP client for Lessgravity Engine APIs.
 * Every user-facing request authenticates strictly with that user's own API token
 * (`Authorization: Bearer <token>`) so Engine enforces full RBAC, quotas, and masking.
 */
import { requestJson } from "./http-client.mjs"

export class EngineApiError extends Error {
  constructor(message, statusCode = 500, body = null) {
    super(message)
    this.name = "EngineApiError"
    this.statusCode = statusCode
    this.body = body
  }
}

export class EngineClient {
  constructor({ baseUrl = "", log = () => {} } = {}) {
    this.explicitBaseUrl = String(baseUrl || "").trim().replace(/\/+$/, "")
    this.resolvedBaseUrl = this.explicitBaseUrl || this.#defaultBaseUrl()
    this.log = log
  }

  #defaultBaseUrl() {
    const envUrl = String(process.env.LESSGRAVITY_ENGINE_URL || "").trim().replace(/\/+$/, "")
    if (envUrl) return envUrl
    const port = Number(process.env.PORT || 8787) || 8787
    return `http://127.0.0.1:${port}`
  }

  configure(baseUrl) {
    this.explicitBaseUrl = String(baseUrl || "").trim().replace(/\/+$/, "")
    this.resolvedBaseUrl = this.explicitBaseUrl || this.#defaultBaseUrl()
  }

  getBaseUrl() {
    return this.resolvedBaseUrl
  }

  async #request(method, path, { token = null, body = undefined, timeoutMs = 15_000 } = {}) {
    const headers = {}
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }

    const candidates = [this.resolvedBaseUrl]
    if (!this.explicitBaseUrl && this.resolvedBaseUrl.includes("127.0.0.1")) {
      candidates.push(this.resolvedBaseUrl.replace("127.0.0.1", "localhost"))
    }

    let lastNetErr = null
    for (let i = 0; i < candidates.length; i++) {
      const base = candidates[i]
      try {
        const res = await requestJson(`${base}${path}`, {
          method,
          headers,
          body,
          timeoutMs,
        })
        this.resolvedBaseUrl = base
        if (!res.ok) {
          const msg =
            res.json?.error?.message ||
            res.json?.message ||
            res.text ||
            `Engine HTTP ${res.status}`
          throw new EngineApiError(String(msg), res.status, res.json)
        }
        return res.json
      } catch (err) {
        if (err instanceof EngineApiError) throw err
        lastNetErr = err
      }
    }
    throw new EngineApiError(
      lastNetErr instanceof Error ? lastNetErr.message : String(lastNetErr || "Engine unreachable"),
      503
    )
  }

  async getHealth() {
    return await this.#request("GET", "/health", { timeoutMs: 8_000 })
  }

  async getMe(token) {
    return await this.#request("GET", "/api/auth/me", { token, timeoutMs: 10_000 })
  }

  async getDashboardOverview(token) {
    return await this.#request("GET", "/api/dashboard/overview", { token })
  }

  async listSessions(token, limit = 200) {
    return await this.#request("GET", `/api/sessions?limit=${encodeURIComponent(limit)}`, { token })
  }

  async createSession(token, payload = {}) {
    return await this.#request("POST", "/api/sessions", { token, body: payload })
  }

  async getSession(token, sessionId, { limit = 20, turns } = {}) {
    const qs = new URLSearchParams()
    if (turns) qs.set("turns", String(turns))
    else if (limit) qs.set("limit", String(limit))
    const suffix = qs.toString() ? `?${qs.toString()}` : ""
    return await this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}${suffix}`, { token })
  }

  async getSessionLatestMessages(token, sessionId, limit = 1) {
    return await this.#request(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${encodeURIComponent(limit)}`,
      { token, timeoutMs: 3_000 }
    )
  }

  async updateSession(token, sessionId, patch) {
    return await this.#request("PATCH", `/api/sessions/${encodeURIComponent(sessionId)}`, {
      token,
      body: patch,
    })
  }

  async deleteSession(token, sessionId) {
    return await this.#request("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`, { token })
  }

  async sendMessage(token, sessionId, payload) {
    return await this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      token,
      body: payload,
      timeoutMs: 20_000,
    })
  }

  async stopSession(token, sessionId) {
    return await this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
      token,
      body: {},
    })
  }

  async continueSession(token, sessionId, payload = {}) {
    return await this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/continue`, {
      token,
      body: payload,
    })
  }

  async compactSession(token, sessionId) {
    return await this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/context/compact`,
      { token, body: { mode: "manual" }, timeoutMs: 30_000 }
    )
  }

  async getQueue(token, sessionId) {
    return await this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/queue`, { token })
  }

  async deleteQueueItem(token, sessionId, itemId) {
    return await this.#request(
      "DELETE",
      `/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`,
      { token }
    )
  }

  async runNextQueueItem(token, sessionId, payload = {}) {
    return await this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/queue/run-next`,
      { token, body: payload }
    )
  }

  async answerQuestion(token, sessionId, questionId, payload) {
    return await this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}/answer`,
      { token, body: payload }
    )
  }

  async listAccounts(token) {
    return await this.#request("GET", "/api/accounts", { token })
  }

  async refreshAccount(token, accountId) {
    return await this.#request("POST", `/api/accounts/${encodeURIComponent(accountId)}/refresh`, {
      token,
      body: {},
      timeoutMs: 30_000,
    })
  }

  async refreshAllAccounts(token) {
    return await this.#request("POST", "/api/accounts/refresh-all", {
      token,
      body: {},
      timeoutMs: 60_000,
    })
  }

  async refreshAllQuotasAdmin(token) {
    return await this.#request("POST", "/api/accounts/refresh-quotas", {
      token,
      body: {},
      timeoutMs: 60_000,
    })
  }

  async updateAccount(token, accountId, patch) {
    return await this.#request("PATCH", `/api/accounts/${encodeURIComponent(accountId)}`, {
      token,
      body: patch,
    })
  }

  async listModels(token) {
    return await this.#request("GET", "/v1/models", { token })
  }

  async listProxies(token) {
    return await this.#request("GET", "/api/proxies", { token })
  }

  async probeProxy(token, proxyId) {
    return await this.#request("POST", `/api/proxies/${encodeURIComponent(proxyId)}/probe`, {
      token,
      body: {},
      timeoutMs: 25_000,
    })
  }

  async getPcBridgeStatus(token) {
    return await this.#request("GET", "/api/pc-bridge/status", { token })
  }

  async disconnectPcBridge(token, clientId = "") {
    const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : ""
    return await this.#request("DELETE", `/api/pc-bridge/binding${qs}`, { token })
  }

  async listPcApprovals(token, status = "pending") {
    return await this.#request(
      "GET",
      `/api/pc-approvals?status=${encodeURIComponent(status)}`,
      { token }
    )
  }

  async decidePcApproval(token, approvalId, payload) {
    return await this.#request(
      "POST",
      `/api/pc-approvals/${encodeURIComponent(approvalId)}/decision`,
      { token, body: payload }
    )
  }

  async clearCooldownsAdmin(token) {
    return await this.#request("POST", "/api/admin/clear-cooldowns", { token, body: {} })
  }

  async getUpdatesStatus(token) {
    return await this.#request("GET", "/api/updates/status", { token })
  }

  async getUserPreferences(token) {
    return await this.#request("GET", "/api/user/preferences", { token })
  }
}

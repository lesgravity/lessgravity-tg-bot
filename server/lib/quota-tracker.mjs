/**
 * Stateful account quota/health/balance diff tracker & proxy health transition tracker.
 * Compares consecutive snapshots and emits structured change descriptors without
 * false-alarming on initial baseline load.
 */

function clampPct(val) {
  if (val === null || val === undefined) return null
  const n = Number(val)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, Math.round(n)))
}

export function extractAccountSnapshot(account) {
  if (!account || typeof account !== "object" || !account.id) return null
  const quota = account.quota && typeof account.quota === "object" ? account.quota : {}
  const rawBilling = account.billing || quota.billing || null

  const groups = {}
  if (Array.isArray(quota.groups)) {
    for (const g of quota.groups) {
      if (!g || !g.id) continue
      const windows = {}
      for (const w of Array.isArray(g.windows) ? g.windows : []) {
        if (!w || !w.id) continue
        const pct = clampPct(w.remainingPct)
        if (pct === null) continue
        windows[String(w.id)] = {
          id: String(w.id),
          label: String(w.label || w.id),
          remainingPct: pct,
          resetAt: w.resetAt || null,
        }
      }
      if (Object.keys(windows).length > 0) {
        groups[String(g.id)] = {
          id: String(g.id),
          displayName: String(g.displayName || g.id),
          windows,
        }
      }
    }
  }

  const isPayg = account.authType === "api_key" || account.authType === "relay"
  const billing =
    rawBilling && typeof rawBilling === "object"
      ? {
          balanceAmount:
            typeof rawBilling.balanceAmount === "number" && Number.isFinite(rawBilling.balanceAmount)
              ? Number(rawBilling.balanceAmount.toFixed(4))
              : null,
          balanceCurrency: String(rawBilling.balanceCurrency || "USD"),
          spentUsd:
            typeof rawBilling.spentUsd === "number" && Number.isFinite(rawBilling.spentUsd)
              ? Number(rawBilling.spentUsd.toFixed(6))
              : 0,
        }
      : null

  return {
    id: String(account.id),
    provider: String(account.provider || "").toLowerCase(),
    label: String(account.label || account.email || account.id),
    ownerUserId: account.ownerUserId ? String(account.ownerUserId) : null,
    isShared: Boolean(account.isShared),
    authType: String(account.authType || "oauth"),
    isPayg,
    enabled: account.enabled !== false,
    healthStatus: String(account.healthStatus || "healthy"),
    overallRemainingPct: isPayg ? null : clampPct(quota.overallRemainingPct ?? 100),
    fiveHourRemainingPct: isPayg ? null : clampPct(quota.fiveHourRemainingPct ?? quota.overallRemainingPct ?? 100),
    weeklyRemainingPct: isPayg ? null : clampPct(quota.weeklyRemainingPct ?? 100),
    resetAt: quota.resetAt || null,
    cooldownUntil: account.cooldownUntil || null,
    groups,
    billing,
    lastError: String(account.lastError || ""),
    updatedAt: account.updatedAt || new Date().toISOString(),
  }
}

export class QuotaTracker {
  constructor(initialSnapshots = {}) {
    this.snapshots = new Map()
    if (initialSnapshots && typeof initialSnapshots === "object") {
      for (const [id, snap] of Object.entries(initialSnapshots)) {
        if (snap && typeof snap === "object" && snap.id) {
          this.snapshots.set(String(id), snap)
        }
      }
    }
  }

  getSnapshot(accountId) {
    return this.snapshots.get(String(accountId)) || null
  }

  getAllSnapshots() {
    return Array.from(this.snapshots.values())
  }

  exportSnapshots() {
    const out = {}
    for (const [id, snap] of this.snapshots.entries()) {
      out[id] = snap
    }
    return out
  }

  removeAccount(accountId) {
    const id = String(accountId || "")
    const prev = this.snapshots.get(id) || null
    this.snapshots.delete(id)
    if (!prev) return null
    return {
      type: "account_deleted",
      accountId: id,
      snapshot: prev,
    }
  }

  /**
   * Observes a new account object and returns detected changes compared to previous state.
   */
  observe(account, action = "updated", opts = {}) {
    const next = extractAccountSnapshot(account)
    if (!next) return { snapshot: null, changes: [] }

    const prev = this.snapshots.get(next.id)
    this.snapshots.set(next.id, next)

    // First observation establishes silent baseline unless explicitly created
    if (!prev) {
      if (action === "created") {
        return {
          snapshot: next,
          changes: [{ type: "account_created", accountId: next.id }],
        }
      }
      return { snapshot: next, changes: [] }
    }

    const changes = []
    const windowPairs = this.#collectWindowPairs(prev, next)
    const modelId = typeof opts.modelId === "string" && opts.modelId.trim() ? opts.modelId.trim() : undefined

    let emittedRestore = false
    let emittedDeplete = false

    for (const wp of windowPairs) {
      const { key, label, beforePct, afterPct, resetAt } = wp
      const delta = afterPct - beforePct

      const wasDepleted = beforePct <= 5 || prev.healthStatus === "rate_limited"
      const becameRestored =
        (beforePct === 0 && afterPct > 0) ||
        (wasDepleted && afterPct >= 20) ||
        (delta >= 15 && afterPct >= 50) ||
        (prev.healthStatus === "rate_limited" && next.healthStatus === "healthy" && afterPct > 0)

      if (becameRestored && delta > 0) {
        emittedRestore = true
        changes.push({
          type: "quota_restored",
          accountId: next.id,
          windowKey: key,
          windowLabel: label,
          beforePct,
          afterPct,
          deltaPct: delta,
          resetAt,
        })
        continue
      }

      const becameDepleted =
        (beforePct > 0 && afterPct === 0) ||
        (action === "model_rate_limited" && afterPct === 0 && prev.healthStatus !== "rate_limited")

      if (becameDepleted) {
        emittedDeplete = true
        changes.push({
          type: "quota_depleted",
          accountId: next.id,
          windowKey: key,
          windowLabel: label,
          beforePct,
          afterPct: 0,
          deltaPct: -beforePct,
          resetAt,
          ...(modelId ? { modelId } : {}),
        })
        continue
      }

      if (delta !== 0) {
        changes.push({
          type: "quota_changed",
          accountId: next.id,
          windowKey: key,
          windowLabel: label,
          beforePct,
          afterPct,
          deltaPct: delta,
          resetAt,
        })
      }
    }

    if (
      !emittedRestore &&
      !emittedDeplete &&
      prev.healthStatus !== "rate_limited" &&
      next.healthStatus === "rate_limited"
    ) {
      emittedDeplete = true
      changes.push({
        type: "quota_depleted",
        accountId: next.id,
        windowKey: "overall",
        windowLabel: modelId || "Overall",
        beforePct: prev.overallRemainingPct ?? 100,
        afterPct: 0,
        deltaPct: -(prev.overallRemainingPct ?? 100),
        resetAt: next.resetAt || next.cooldownUntil,
        ...(modelId ? { modelId } : {}),
      })
    } else if (
      !emittedRestore &&
      prev.healthStatus === "rate_limited" &&
      next.healthStatus === "healthy"
    ) {
      emittedRestore = true
      changes.push({
        type: "quota_restored",
        accountId: next.id,
        windowKey: "overall",
        windowLabel: "Overall",
        beforePct: prev.overallRemainingPct ?? 0,
        afterPct: next.overallRemainingPct ?? 100,
        deltaPct: (next.overallRemainingPct ?? 100) - (prev.overallRemainingPct ?? 0),
        resetAt: next.resetAt,
      })
    }

    if (prev.healthStatus !== next.healthStatus) {
      const coveredByRestore =
        emittedRestore && prev.healthStatus === "rate_limited" && next.healthStatus === "healthy"
      const coveredByDeplete = emittedDeplete && next.healthStatus === "rate_limited"
      if (!coveredByRestore && !coveredByDeplete) {
        changes.push({
          type: "health_changed",
          accountId: next.id,
          fromStatus: prev.healthStatus,
          toStatus: next.healthStatus,
        })
      }
    }

    if (action === "model_unavailable" && modelId) {
      changes.push({
        type: "model_unavailable",
        accountId: next.id,
        modelId,
      })
    }

    if (
      prev.billing &&
      next.billing &&
      typeof prev.billing.balanceAmount === "number" &&
      typeof next.billing.balanceAmount === "number"
    ) {
      const diff = Number((next.billing.balanceAmount - prev.billing.balanceAmount).toFixed(4))
      if (Math.abs(diff) >= 0.01) {
        changes.push({
          type: "balance_changed",
          accountId: next.id,
          beforeBalance: prev.billing.balanceAmount,
          afterBalance: next.billing.balanceAmount,
          delta: diff,
          currency: next.billing.balanceCurrency || "USD",
        })
      }
    }

    return { snapshot: next, changes }
  }

  #collectWindowPairs(prev, next) {
    const pairs = []
    const nextGroupIds = Object.keys(next.groups || {})
    if (nextGroupIds.length > 0) {
      for (const gid of nextGroupIds) {
        const ng = next.groups[gid]
        const pg = prev.groups?.[gid]
        for (const [wid, nw] of Object.entries(ng.windows || {})) {
          const pw = pg?.windows?.[wid]
          if (!pw) continue
          pairs.push({
            key: `${gid}:${wid}`,
            label: `${ng.displayName} · ${nw.label}`,
            beforePct: pw.remainingPct,
            afterPct: nw.remainingPct,
            resetAt: nw.resetAt || next.resetAt,
          })
        }
      }
    }

    // Fallback to top-level 5h / weekly / overall windows if no group windows matched
    if (pairs.length === 0 && !next.isPayg) {
      if (
        prev.fiveHourRemainingPct !== null &&
        next.fiveHourRemainingPct !== null &&
        prev.fiveHourRemainingPct !== next.fiveHourRemainingPct
      ) {
        pairs.push({
          key: "5h",
          label: "5h",
          beforePct: prev.fiveHourRemainingPct,
          afterPct: next.fiveHourRemainingPct,
          resetAt: next.resetAt,
        })
      }
      if (
        prev.weeklyRemainingPct !== null &&
        next.weeklyRemainingPct !== null &&
        prev.weeklyRemainingPct !== next.weeklyRemainingPct
      ) {
        pairs.push({
          key: "weekly",
          label: "Weekly",
          beforePct: prev.weeklyRemainingPct,
          afterPct: next.weeklyRemainingPct,
          resetAt: next.resetAt,
        })
      }
      if (
        pairs.length === 0 &&
        prev.overallRemainingPct !== null &&
        next.overallRemainingPct !== null
      ) {
        pairs.push({
          key: "overall",
          label: "Overall",
          beforePct: prev.overallRemainingPct,
          afterPct: next.overallRemainingPct,
          resetAt: next.resetAt,
        })
      }
    }
    return pairs
  }
}

export class ProxyHealthTracker {
  constructor() {
    this.statuses = new Map()
  }

  seed(proxies) {
    for (const raw of Array.isArray(proxies) ? proxies : []) {
      if (!raw || typeof raw !== "object") continue
      if (raw.id && typeof raw.healthStatus === "string") {
        this.statuses.set(String(raw.id), raw.healthStatus)
      }
    }
  }

  observe(rawProxy, explicitPreviousStatus) {
    if (!rawProxy || typeof rawProxy !== "object") return null
    if (!rawProxy.id || typeof rawProxy.healthStatus !== "string") return null
    const id = String(rawProxy.id)
    const toStatus = rawProxy.healthStatus
    const prev = explicitPreviousStatus || this.statuses.get(id)
    this.statuses.set(id, toStatus)
    if (!prev || prev === toStatus) return null
    if (toStatus === "unchecked") return null
    return {
      proxy: {
        id,
        name: String(rawProxy.name || rawProxy.host || id),
        healthStatus: toStatus,
        latencyMs: Number(rawProxy.latencyMs) || 0,
        lastError: String(rawProxy.lastError || ""),
        country: String(rawProxy.country || ""),
      },
      fromStatus: prev,
      toStatus,
    }
  }
}

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { ProxyHealthTracker, QuotaTracker } from "../server/lib/quota-tracker.mjs"

describe("QuotaTracker", () => {
  it("records silent baseline on first observation and detects restore, depletion, partial delta, health, and PAYG balance", () => {
    const tracker = new QuotaTracker()

    const initialSub = {
      id: "acc_ag_1",
      provider: "antigravity",
      label: "AG Pro 1",
      authType: "oauth",
      enabled: true,
      healthStatus: "rate_limited",
      quota: {
        overallRemainingPct: 0,
        fiveHourRemainingPct: 0,
        weeklyRemainingPct: 80,
        resetAt: "2026-12-23T12:00:00Z",
        groups: [
          {
            id: "claude_gpt",
            displayName: "Claude / GPT",
            windows: [
              { id: "5h", label: "Лимит 5ч", remainingPct: 0, resetAt: "2026-12-23T12:00:00Z" },
              { id: "weekly", label: "Недельный лимит", remainingPct: 80, resetAt: "2026-12-29T00:00:00Z" },
            ],
          },
        ],
      },
    }

    // 1. First observation = silent baseline
    const r1 = tracker.observe(initialSub, "sync")
    assert.equal(r1.changes.length, 0)

    // 2. Quota restored 0% -> 100% + healthy
    const restoredSub = {
      ...initialSub,
      healthStatus: "healthy",
      quota: {
        ...initialSub.quota,
        overallRemainingPct: 100,
        fiveHourRemainingPct: 100,
        groups: [
          {
            id: "claude_gpt",
            displayName: "Claude / GPT",
            windows: [
              { id: "5h", label: "Лимит 5ч", remainingPct: 100, resetAt: "2026-12-23T17:00:00Z" },
              { id: "weekly", label: "Недельный лимит", remainingPct: 80, resetAt: "2026-12-29T00:00:00Z" },
            ],
          },
        ],
      },
    }
    const r2 = tracker.observe(restoredSub, "updated")
    assert.ok(r2.changes.some((c) => c.type === "quota_restored" && c.beforePct === 0 && c.afterPct === 100))

    // 3. Partial consumption 100% -> 72%
    const partialSub = {
      ...restoredSub,
      quota: {
        ...restoredSub.quota,
        overallRemainingPct: 72,
        fiveHourRemainingPct: 72,
        groups: [
          {
            id: "claude_gpt",
            displayName: "Claude / GPT",
            windows: [
              { id: "5h", label: "Лимит 5ч", remainingPct: 72, resetAt: "2026-12-23T17:00:00Z" },
              { id: "weekly", label: "Недельный лимит", remainingPct: 80, resetAt: "2026-12-29T00:00:00Z" },
            ],
          },
        ],
      },
    }
    const r3 = tracker.observe(partialSub, "updated")
    assert.ok(r3.changes.some((c) => c.type === "quota_changed" && c.beforePct === 100 && c.afterPct === 72))

    // 4. Exhaustion 72% -> 0% + rate_limited
    const depletedSub = {
      ...partialSub,
      healthStatus: "rate_limited",
      quota: {
        ...partialSub.quota,
        overallRemainingPct: 0,
        fiveHourRemainingPct: 0,
        groups: [
          {
            id: "claude_gpt",
            displayName: "Claude / GPT",
            windows: [
              { id: "5h", label: "Лимит 5ч", remainingPct: 0, resetAt: "2026-12-23T17:00:00Z" },
              { id: "weekly", label: "Недельный лимит", remainingPct: 80, resetAt: "2026-12-29T00:00:00Z" },
            ],
          },
        ],
      },
    }
    const r4 = tracker.observe(depletedSub, "model_rate_limited")
    assert.ok(r4.changes.some((c) => c.type === "quota_depleted" && c.beforePct === 72 && c.afterPct === 0))

    // 5. Health transition -> expired_401
    const expiredSub = {
      ...depletedSub,
      healthStatus: "expired_401",
    }
    const r5 = tracker.observe(expiredSub, "health_changed")
    assert.ok(r5.changes.some((c) => c.type === "health_changed" && c.toStatus === "expired_401"))

    // 6. PAYG balance change
    const payg1 = {
      id: "acc_or_1",
      provider: "openrouter",
      label: "OpenRouter",
      authType: "api_key",
      enabled: true,
      healthStatus: "healthy",
      billing: { mode: "payg", balanceAmount: 10.5, balanceCurrency: "USD", spentUsd: 1.2 },
    }
    assert.equal(tracker.observe(payg1).changes.length, 0)
    const payg2 = {
      ...payg1,
      billing: { mode: "payg", balanceAmount: 25.0, balanceCurrency: "USD", spentUsd: 1.2 },
    }
    const rPayg = tracker.observe(payg2)
    assert.ok(rPayg.changes.some((c) => c.type === "balance_changed" && c.beforeBalance === 10.5 && c.afterBalance === 25))

    // 7. Account created, model_unavailable, and deleted
    const rCreated = tracker.observe(
      { id: "acc_new", provider: "codex", label: "Codex New", authType: "oauth", enabled: true, healthStatus: "healthy" },
      "created"
    )
    assert.ok(rCreated.changes.some((c) => c.type === "account_created"))

    const rUnavail = tracker.observe(
      { id: "acc_new", provider: "codex", label: "Codex New", authType: "oauth", enabled: true, healthStatus: "healthy" },
      "model_unavailable",
      { modelId: "gpt-5.3-codex" }
    )
    assert.ok(rUnavail.changes.some((c) => c.type === "model_unavailable" && c.modelId === "gpt-5.3-codex"))

    const removed = tracker.removeAccount("acc_new")
    assert.equal(removed?.type, "account_deleted")
    assert.equal(removed?.snapshot?.label, "Codex New")
  })

  it("ProxyHealthTracker tracks degraded/blocked transitions and recovery to healthy without false positives", () => {
    const pt = new ProxyHealthTracker()
    pt.seed([{ id: "px_1", name: "NL-1", healthStatus: "healthy" }])

    // Same status -> null
    assert.equal(pt.observe({ id: "px_1", name: "NL-1", healthStatus: "healthy" }), null)

    // Transition healthy -> degraded
    const t1 = pt.observe({ id: "px_1", name: "NL-1", healthStatus: "degraded", latencyMs: 950, lastError: "timeout" })
    assert.equal(t1?.fromStatus, "healthy")
    assert.equal(t1?.toStatus, "degraded")

    // Recovery degraded -> healthy
    const t2 = pt.observe({ id: "px_1", name: "NL-1", healthStatus: "healthy", latencyMs: 120 })
    assert.equal(t2?.fromStatus, "degraded")
    assert.equal(t2?.toStatus, "healthy")

    // Explicit previousStatus without prior seed
    const t3 = pt.observe({ id: "px_2", name: "DE-2", healthStatus: "blocked" }, "healthy")
    assert.equal(t3?.fromStatus, "healthy")
    assert.equal(t3?.toStatus, "blocked")
  })
})

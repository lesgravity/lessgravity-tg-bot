import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { QuotaTracker } from "../server/lib/quota-tracker.mjs"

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
  })
})

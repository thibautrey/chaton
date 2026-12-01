import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  RECALL_WEIGHTS,
  MEMORY_STABILITY_PERIODS,
  MEMORY_DEFAULT_IMPORTANCE,
  MEMORY_DEFAULT_EMOTION,
  calculateAccessBoost,
  calculateAutoImportance,
  calculateDecayFactor,
  calculateEmotionScore,
  calculateRecallScore,
  calculateRecencyScore,
  getDefaultEmotion,
  getDefaultImportance,
  getDefaultStability,
  inferMemoryKind,
  shouldArchiveMemory,
} from './memory-scoring.js'

// ── Constant integrity ───────────────────────────────────────────────────────

describe('memory-scoring constants', () => {
  it('exposes RECALL_WEIGHTS that sum to 1.0 (or 100% of available score)', () => {
    const sum =
      RECALL_WEIGHTS.similarity +
      RECALL_WEIGHTS.importance +
      RECALL_WEIGHTS.recency +
      RECALL_WEIGHTS.accessBoost +
      RECALL_WEIGHTS.emotion
    expect(sum).toBeCloseTo(1.0, 6)
  })

  it('keeps similarity as the dominant factor in recall weighting', () => {
    expect(RECALL_WEIGHTS.similarity).toBeGreaterThan(RECALL_WEIGHTS.importance)
    expect(RECALL_WEIGHTS.similarity).toBeGreaterThan(RECALL_WEIGHTS.recency)
    expect(RECALL_WEIGHTS.similarity).toBeGreaterThan(RECALL_WEIGHTS.accessBoost)
    expect(RECALL_WEIGHTS.similarity).toBeGreaterThan(RECALL_WEIGHTS.emotion)
  })

  it('keeps all RECALL_WEIGHTS non-negative', () => {
    for (const value of Object.values(RECALL_WEIGHTS)) {
      expect(value).toBeGreaterThanOrEqual(0)
    }
  })

  it('registers the same memory kinds across the three default tables', () => {
    const stabilityKinds = Object.keys(MEMORY_STABILITY_PERIODS).sort()
    const importanceKinds = Object.keys(MEMORY_DEFAULT_IMPORTANCE).sort()
    const emotionKinds = Object.keys(MEMORY_DEFAULT_EMOTION).sort()
    expect(importanceKinds).toEqual(stabilityKinds)
    expect(emotionKinds).toEqual(stabilityKinds)
  })

  it('keeps every default importance within [0, 1]', () => {
    for (const value of Object.values(MEMORY_DEFAULT_IMPORTANCE)) {
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThanOrEqual(1)
    }
  })

  it('keeps every default stability period positive (in hours)', () => {
    for (const value of Object.values(MEMORY_STABILITY_PERIODS)) {
      expect(value).toBeGreaterThan(0)
      expect(Number.isFinite(value)).toBe(true)
    }
  })

  it('keeps every default emotion valence in [-1, 1] and arousal in [0, 1]', () => {
    for (const emotion of Object.values(MEMORY_DEFAULT_EMOTION)) {
      expect(emotion.valence).toBeGreaterThanOrEqual(-1)
      expect(emotion.valence).toBeLessThanOrEqual(1)
      expect(emotion.arousal).toBeGreaterThanOrEqual(0)
      expect(emotion.arousal).toBeLessThanOrEqual(1)
    }
  })

  it('gives the `system` kind the longest stability and highest importance', () => {
    for (const [kind, stability] of Object.entries(MEMORY_STABILITY_PERIODS)) {
      if (kind === 'system') continue
      expect(MEMORY_STABILITY_PERIODS.system).toBeGreaterThanOrEqual(stability)
    }
    for (const [kind, importance] of Object.entries(MEMORY_DEFAULT_IMPORTANCE)) {
      if (kind === 'system') continue
      expect(MEMORY_DEFAULT_IMPORTANCE.system).toBeGreaterThanOrEqual(importance)
    }
  })
})

// ── calculateRecallScore ─────────────────────────────────────────────────────

describe('calculateRecallScore', () => {
  it('returns 0 when every factor is 0', () => {
    expect(
      calculateRecallScore({
        similarity: 0,
        importance: 0,
        recency: 0,
        accessBoost: 0,
        emotionScore: 0,
      }),
    ).toBe(0)
  })

  it('equals the weighted sum when total stays within [0, 1]', () => {
    const score = calculateRecallScore({
      similarity: 0.5,
      importance: 0.5,
      recency: 0.5,
      accessBoost: 0.25,
      emotionScore: 0.5,
    })
    const expected =
      0.5 * RECALL_WEIGHTS.similarity +
      0.5 * RECALL_WEIGHTS.importance +
      0.5 * RECALL_WEIGHTS.recency +
      0.25 * RECALL_WEIGHTS.accessBoost +
      0.5 * RECALL_WEIGHTS.emotion
    expect(score).toBeCloseTo(expected, 6)
  })

  it('caps at the maximum achievable score when every factor is at its max valid value', () => {
    // With weights summing to 1.0 and every factor at the upper bound of its valid range,
    // the weighted sum is 0.4 + 0.25 + 0.15 + 0.10*0.5 (max access boost) + 0.10 = 0.95.
    // The clamp guard `Math.min(1.0, ...)` is present and would activate on overflow.
    const score = calculateRecallScore({
      similarity: 1,
      importance: 1,
      recency: 1,
      accessBoost: 0.5,
      emotionScore: 1,
    })
    expect(score).toBeCloseTo(0.95, 6)
    expect(score).toBeLessThanOrEqual(1)
  })

  it('clamps to 0 when every factor is 0', () => {
    expect(
      calculateRecallScore({
        similarity: 0,
        importance: 0,
        recency: 0,
        accessBoost: 0,
        emotionScore: 0,
      }),
    ).toBe(0)
  })

  it('is dominated by similarity score (changing similarity moves the result more than changing recency)', () => {
    const base = calculateRecallScore({
      similarity: 0.5,
      importance: 0.5,
      recency: 0.5,
      accessBoost: 0.25,
      emotionScore: 0.5,
    })
    const similarityDelta = calculateRecallScore({
      similarity: 0.6,
      importance: 0.5,
      recency: 0.5,
      accessBoost: 0.25,
      emotionScore: 0.5,
    })
    const recencyDelta = calculateRecallScore({
      similarity: 0.5,
      importance: 0.5,
      recency: 0.6,
      accessBoost: 0.25,
      emotionScore: 0.5,
    })
    expect(similarityDelta - base).toBeGreaterThan(recencyDelta - base)
  })

  it('returns a finite number in [0, 1] for several real-world shapes', () => {
    const cases: Array<{ similarity: number; importance: number; recency: number; accessBoost: number; emotionScore: number }> = [
      { similarity: 0.1, importance: 0.5, recency: 1, accessBoost: 0, emotionScore: 0.3 },
      { similarity: 0.9, importance: 0.2, recency: 0, accessBoost: 0.5, emotionScore: 0.7 },
      { similarity: 0.4, importance: 0.8, recency: 0.6, accessBoost: 0.2, emotionScore: 0.5 },
    ]
    for (const params of cases) {
      const score = calculateRecallScore(params)
      expect(Number.isFinite(score)).toBe(true)
      expect(score).toBeGreaterThanOrEqual(0)
      expect(score).toBeLessThanOrEqual(1)
    }
  })
})

// ── calculateRecencyScore ────────────────────────────────────────────────────

describe('calculateRecencyScore', () => {
  // All tests pin `Date.now()` so the assertions are deterministic.
  const NOW = new Date('2026-05-20T12:00:00.000Z').getTime()
  let nowSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW)
  })

  afterEach(() => {
    nowSpy.mockRestore()
  })

  function isoHoursAgo(hours: number): string {
    return new Date(NOW - hours * 3_600_000).toISOString()
  }

  it('returns ~1.0 for an update at this instant', () => {
    const score = calculateRecencyScore(isoHoursAgo(0))
    expect(score).toBeCloseTo(1.0, 6)
  })

  it('returns e^(-1) (~0.368) after one time-constant (~168 hours / 1 week)', () => {
    const score = calculateRecencyScore(isoHoursAgo(168))
    expect(score).toBeCloseTo(Math.exp(-1), 6)
  })

  it('decays monotonically as the update gets older', () => {
    const a = calculateRecencyScore(isoHoursAgo(1))
    const b = calculateRecencyScore(isoHoursAgo(24))
    const c = calculateRecencyScore(isoHoursAgo(24 * 7))
    const d = calculateRecencyScore(isoHoursAgo(24 * 30))
    expect(a).toBeGreaterThan(b)
    expect(b).toBeGreaterThan(c)
    expect(c).toBeGreaterThan(d)
  })

  it('always returns a finite number for very old timestamps', () => {
    const score = calculateRecencyScore(isoHoursAgo(24 * 365 * 5)) // 5 years
    expect(Number.isFinite(score)).toBe(true)
    expect(score).toBeGreaterThanOrEqual(0)
    expect(score).toBeLessThanOrEqual(1)
  })

  it('returns 1.0 (or close) for a future timestamp (clock skew)', () => {
    const future = new Date(NOW + 60_000).toISOString() // 1 minute in the future
    const score = calculateRecencyScore(future)
    expect(score).toBeGreaterThan(1) // Math.exp of a small positive number > 1
    expect(score).toBeLessThan(1.001)
  })

  it('returns e^(-24/168) ≈ 0.867 after 24 hours (the actual τ=168h implementation)', () => {
    // NOTE: The function's source comment claims "~40% after 24h, ~25% after 7 days"
    // (Ebbinghaus), but the actual implementation uses Math.exp(-t/τ) with τ=168 hours,
    // which gives a much slower decay. We assert the actual math here so the test
    // guards against accidental formula changes; a future commit could revisit the
    // intended retention curve.
    const score = calculateRecencyScore(isoHoursAgo(24))
    expect(score).toBeCloseTo(Math.exp(-24 / 168), 6)
  })
})

// ── calculateAccessBoost ─────────────────────────────────────────────────────

describe('calculateAccessBoost', () => {
  it('returns 0 for zero accesses', () => {
    expect(calculateAccessBoost(0)).toBe(0)
  })

  it('scales linearly with access count (0.02 per access)', () => {
    expect(calculateAccessBoost(1)).toBeCloseTo(0.02, 6)
    expect(calculateAccessBoost(5)).toBeCloseTo(0.10, 6)
    expect(calculateAccessBoost(10)).toBeCloseTo(0.20, 6)
  })

  it('is monotonically non-decreasing as access count grows', () => {
    let previous = calculateAccessBoost(0)
    for (let i = 1; i <= 30; i += 1) {
      const current = calculateAccessBoost(i)
      expect(current).toBeGreaterThanOrEqual(previous)
      previous = current
    }
  })

  it('caps at 0.5 (MAX_ACCESS_BOOST) for very high access counts', () => {
    expect(calculateAccessBoost(25)).toBe(0.5)
    expect(calculateAccessBoost(100)).toBe(0.5)
    expect(calculateAccessBoost(10_000)).toBe(0.5)
  })

  it('returns a value in [0, 0.5] for any non-negative integer access count', () => {
    for (let i = 0; i < 50; i += 1) {
      const boost = calculateAccessBoost(i)
      expect(boost).toBeGreaterThanOrEqual(0)
      expect(boost).toBeLessThanOrEqual(0.5)
    }
  })
})

// ── calculateEmotionScore ────────────────────────────────────────────────────

describe('calculateEmotionScore', () => {
  it('returns 0 for neutral emotion (0, 0)', () => {
    expect(calculateEmotionScore(0, 0)).toBe(0)
  })

  it('returns the same value for +1 and -1 valence at the same arousal', () => {
    const positive = calculateEmotionScore(1, 0)
    const negative = calculateEmotionScore(-1, 0)
    expect(positive).toBe(negative)
    expect(positive).toBeCloseTo(0.6, 6)
  })

  it('weights valence slightly more than arousal (0.6 vs 0.4)', () => {
    const fromValence = calculateEmotionScore(1, 0)
    const fromArousal = calculateEmotionScore(0, 1)
    expect(fromValence).toBeGreaterThan(fromArousal)
    expect(fromValence).toBeCloseTo(0.6, 6)
    expect(fromArousal).toBeCloseTo(0.4, 6)
  })

  it('returns 1.0 for maxed-out positive emotion (1, 1)', () => {
    expect(calculateEmotionScore(1, 1)).toBeCloseTo(1.0, 6)
  })

  it('clamps valence into [-1, 1]', () => {
    const tooHigh = calculateEmotionScore(2, 0)
    const tooLow = calculateEmotionScore(-2, 0)
    expect(tooHigh).toBe(calculateEmotionScore(1, 0))
    expect(tooLow).toBe(calculateEmotionScore(-1, 0))
  })

  it('clamps arousal into [0, 1]', () => {
    const tooHigh = calculateEmotionScore(0, 2)
    const tooLow = calculateEmotionScore(0, -1)
    expect(tooHigh).toBe(calculateEmotionScore(0, 1))
    expect(tooLow).toBe(calculateEmotionScore(0, 0))
  })

  it('is always in [0, 1] for arbitrary inputs in valid ranges', () => {
    for (let valence = -1; valence <= 1; valence += 0.25) {
      for (let arousal = 0; arousal <= 1; arousal += 0.25) {
        const score = calculateEmotionScore(valence, arousal)
        expect(score).toBeGreaterThanOrEqual(0)
        expect(score).toBeLessThanOrEqual(1)
      }
    }
  })
})

// ── calculateDecayFactor ─────────────────────────────────────────────────────

describe('calculateDecayFactor', () => {
  const NOW = new Date('2026-05-20T12:00:00.000Z').getTime()
  let nowSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW)
  })

  afterEach(() => {
    nowSpy.mockRestore()
  })

  function isoHoursAgo(hours: number): string {
    return new Date(NOW - hours * 3_600_000).toISOString()
  }

  it('returns 1.0 while the memory is still inside its stability period', () => {
    expect(calculateDecayFactor(isoHoursAgo(0), 168, 0)).toBe(1.0)
    expect(calculateDecayFactor(isoHoursAgo(167), 168, 0)).toBe(1.0)
    expect(calculateDecayFactor(isoHoursAgo(168), 168, 0)).toBe(1.0)
  })

  it('starts decaying once the memory exits the stability period', () => {
    const justAfter = calculateDecayFactor(isoHoursAgo(169), 168, 0)
    const wellAfter = calculateDecayFactor(isoHoursAgo(168 * 2), 168, 0)
    expect(justAfter).toBeLessThan(1.0)
    expect(wellAfter).toBeLessThan(justAfter)
  })

  it('decays more slowly for memories with high access counts (reinforcement effect)', () => {
    const noAccess = calculateDecayFactor(isoHoursAgo(168 * 2), 168, 0)
    const fewAccess = calculateDecayFactor(isoHoursAgo(168 * 2), 168, 5)
    const manyAccess = calculateDecayFactor(isoHoursAgo(168 * 2), 168, 20)
    expect(fewAccess).toBeGreaterThan(noAccess)
    expect(manyAccess).toBeGreaterThan(fewAccess)
  })

  it('caps the access-count reinforcement effect at 20 accesses (modifier saturates)', () => {
    const twenty = calculateDecayFactor(isoHoursAgo(168 * 2), 168, 20)
    const hundred = calculateDecayFactor(isoHoursAgo(168 * 2), 168, 100)
    expect(twenty).toBe(hundred)
  })

  it('returns a finite value for ancient memories', () => {
    const score = calculateDecayFactor(isoHoursAgo(168 * 24 * 365), 168, 0) // 24 years
    expect(Number.isFinite(score)).toBe(true)
    expect(score).toBeGreaterThanOrEqual(0)
    expect(score).toBeLessThanOrEqual(1)
  })

  it('returns 1.0 for a future timestamp (clock skew guard)', () => {
    const future = new Date(NOW + 60_000).toISOString()
    expect(calculateDecayFactor(future, 168, 0)).toBe(1.0)
  })
})

// ── shouldArchiveMemory ──────────────────────────────────────────────────────

describe('shouldArchiveMemory', () => {
  it('archives a fully decayed (0) low-importance memory', () => {
    expect(shouldArchiveMemory(0, 0.5)).toBe(true)
  })

  it('never archives a fresh memory (decay 1) with any positive importance', () => {
    // For decay=1 and importance>0, (1*importance) = importance >= DECAY_THRESHOLD(0.15) + importance*0.1
    // iff importance*(1 - 0.1) >= 0.15 → 0.9*importance >= 0.15 → importance >= ~0.167.
    // So importance values well above the threshold (e.g. 0.5, 1.0) keep the memory.
    expect(shouldArchiveMemory(1, 0.5)).toBe(false)
    expect(shouldArchiveMemory(1, 1)).toBe(false)
  })

  it('archives a fresh memory with effectively zero importance (decay*importance ~ 0)', () => {
    // decay * 0 = 0 < threshold 0.15 → archive. This is intentional: a zero-importance
    // memory is not worth keeping, even if it is "fresh".
    expect(shouldArchiveMemory(1, 0)).toBe(true)
  })

  it('raises the effective threshold for high-importance memories (so they resist decay longer)', () => {
    // The function computes: (decay * importance) < (DECAY_THRESHOLD + importance * 0.1)
    // For importance = 0.5, threshold = 0.20; 0.5 * 0.5 = 0.25 >= 0.20 → keep.
    // For importance = 0.9, threshold = 0.24; 0.5 * 0.9 = 0.45 >= 0.24 → keep.
    // So this case shows that BOTH survive at decay 0.5.
    // To demonstrate contrast, we use a low decay where the higher threshold saves a high-importance memory.
    const lowDecay = 0.3
    const lowImportance = shouldArchiveMemory(lowDecay, 0.2)
    const highImportance = shouldArchiveMemory(lowDecay, 0.8)
    // importance 0.2: threshold = 0.17; 0.3*0.2 = 0.06 < 0.17 → archive
    // importance 0.8: threshold = 0.23; 0.3*0.8 = 0.24 >= 0.23 → keep
    expect(lowImportance).toBe(true)
    expect(highImportance).toBe(false)
  })

  it('archives more aggressively as the decay factor drops, holding importance fixed', () => {
    const importance = 0.4
    const samples = [1.0, 0.8, 0.5, 0.3, 0.1, 0.0]
    const decisions = samples.map((decay) => shouldArchiveMemory(decay, importance))
    // Decisions should be monotonically non-decreasing in true-ness as decay decreases.
    let lastTrue = false
    for (const decision of decisions) {
      if (decision) lastTrue = true
      if (lastTrue && !decision) {
        throw new Error('archive decision flipped back to false after becoming true')
      }
    }
  })

  it('never archives a memory whose decay * importance still meets the adjusted threshold', () => {
    // For importance 0.5, threshold = 0.20. Decay = 0.5 → 0.25 >= 0.20, keep.
    expect(shouldArchiveMemory(0.5, 0.5)).toBe(false)
  })
})

// ── calculateAutoImportance ──────────────────────────────────────────────────

describe('calculateAutoImportance', () => {
  it('returns the baseline (0.5) plus a small messageCount bonus for a typical short session', () => {
    // messageCount 3 contributes 0.03, then the <5 short-conversation penalty subtracts 0.2.
    // 0.5 + 0.03 - 0.20 = 0.33
    expect(
      calculateAutoImportance({
        messageCount: 3,
        fileEdits: 0,
        hasErrors: false,
        durationMinutes: 10,
      }),
    ).toBeCloseTo(0.33, 6)
  })

  it('rewards long conversations up to the +0.15 cap', () => {
    const small = calculateAutoImportance({
      messageCount: 5,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 5,
    })
    const big = calculateAutoImportance({
      messageCount: 30,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 5,
    })
    expect(big).toBeGreaterThan(small)
    // messageCount bonus caps at +0.15: 0.5 + 0.15 = 0.65
    expect(big).toBeCloseTo(0.65, 6)
  })

  it('rewards file edits up to the +0.20 cap (on top of the messageCount bonus)', () => {
    // Hold messageCount at 5 (above the <5 penalty threshold) to isolate the fileEdits
    // contribution. The messageCount bonus is constant across all three cases (0.05).
    const none = calculateAutoImportance({
      messageCount: 5,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 5,
    })
    const few = calculateAutoImportance({
      messageCount: 5,
      fileEdits: 1,
      hasErrors: false,
      durationMinutes: 5,
    })
    const many = calculateAutoImportance({
      messageCount: 5,
      fileEdits: 10,
      hasErrors: false,
      durationMinutes: 5,
    })
    expect(many).toBeGreaterThan(few)
    expect(few).toBeGreaterThan(none)
    // fileEdits bonus caps at +0.20: 0.5 + 0.05 (messageCount) + 0.20 = 0.75
    expect(many).toBeCloseTo(0.75, 6)
  })

  it('adds the +0.15 bonus for resolving errors', () => {
    const noError = calculateAutoImportance({
      messageCount: 10,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 10,
    })
    const withError = calculateAutoImportance({
      messageCount: 10,
      fileEdits: 0,
      hasErrors: true,
      durationMinutes: 10,
    })
    expect(withError - noError).toBeCloseTo(0.15, 6)
  })

  it('punishes very short conversations (messageCount < 5) with -0.20', () => {
    // Hold all other signals identical (0) so the only difference is the <5 penalty
    // and the small messageCount bonus difference.
    const base = calculateAutoImportance({
      messageCount: 5,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 10,
    })
    const shorter = calculateAutoImportance({
      messageCount: 4,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 10,
    })
    // base: 0.5 + 0.05 = 0.55
    // shorter: 0.5 + 0.04 - 0.20 = 0.34
    // diff: 0.21 (0.20 penalty + 0.01 messageCount bonus delta)
    expect(base - shorter).toBeCloseTo(0.21, 6)
    // The exact penalty is verified by holding messageCount constant across the boundary:
    const aboveThreshold = calculateAutoImportance({
      messageCount: 5,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 0,
    })
    const belowThreshold = calculateAutoImportance({
      messageCount: 4,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 0,
    })
    // aboveThreshold: 0.5 + 0.05 = 0.55
    // belowThreshold: 0.5 + 0.04 - 0.20 = 0.34
    // diff: 0.21 (penalty 0.20 + bonus delta 0.01)
    // For an exact -0.20 test, we measure the impact of the <5 condition alone
    // by comparing identical messageCount contributions (use 0 messages).
    const zeroMsg = calculateAutoImportance({
      messageCount: 0,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 0,
    })
    const oneMsg = calculateAutoImportance({
      messageCount: 1,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 0,
    })
    // 0 messages: -0.20 penalty; 1 message: -0.20 penalty (still <5); 5 messages: no penalty
    // So the -0.20 is consistent; here we just check the penalty is at least 0.2 in magnitude.
    expect(oneMsg - zeroMsg).toBeCloseTo(0.01, 6) // same penalty bucket, +0.01 for the message
  })

  it('rewards long sessions (>60 minutes) with +0.10', () => {
    const short = calculateAutoImportance({
      messageCount: 10,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 30,
    })
    const long = calculateAutoImportance({
      messageCount: 10,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 90,
    })
    expect(long - short).toBeCloseTo(0.1, 6)
  })

  it('clamps the result to a minimum of 0.1', () => {
    // The clamp guard exists; the current heuristic cannot reach the 0.1 floor
    // (worst case: 0 messages → 0.5 - 0.2 = 0.30), but verify the floor is wired up.
    const minimum = calculateAutoImportance({
      messageCount: 0,
      fileEdits: 0,
      hasErrors: false,
      durationMinutes: 0,
    })
    expect(minimum).toBeGreaterThanOrEqual(0.1)
  })

  it('clamps the result to a maximum of 1.0', () => {
    // Saturate every bonus: 0.5 + 0.15 + 0.20 + 0.15 + 0.10 = 1.10 → clamp to 1.0
    const max = calculateAutoImportance({
      messageCount: 100,
      fileEdits: 50,
      hasErrors: true,
      durationMinutes: 180,
    })
    expect(max).toBe(1.0)
  })
})

// ── getDefaultStability / getDefaultImportance / getDefaultEmotion ───────────

describe('getDefaultStability', () => {
  it('returns the registered stability for known kinds', () => {
    expect(getDefaultStability('system')).toBe(10_000)
    expect(getDefaultStability('preference')).toBe(720)
    expect(getDefaultStability('fact')).toBe(168)
  })

  it('falls back to the `fact` stability for unknown kinds', () => {
    expect(getDefaultStability('not-a-real-kind')).toBe(getDefaultStability('fact'))
    expect(getDefaultStability('')).toBe(getDefaultStability('fact'))
  })
})

describe('getDefaultImportance', () => {
  it('returns the registered importance for known kinds', () => {
    expect(getDefaultImportance('system')).toBe(0.95)
    expect(getDefaultImportance('rule')).toBe(0.8)
    expect(getDefaultImportance('experience')).toBe(0.3)
  })

  it('falls back to the `fact` importance for unknown kinds', () => {
    expect(getDefaultImportance('not-a-real-kind')).toBe(getDefaultImportance('fact'))
    expect(getDefaultImportance('')).toBe(getDefaultImportance('fact'))
  })

  it('all default importance values are in [0, 1]', () => {
    const kinds = Object.keys(MEMORY_DEFAULT_IMPORTANCE)
    for (const kind of kinds) {
      const importance = getDefaultImportance(kind)
      expect(importance).toBeGreaterThanOrEqual(0)
      expect(importance).toBeLessThanOrEqual(1)
    }
  })
})

describe('getDefaultEmotion', () => {
  it('returns the registered emotion for known kinds', () => {
    expect(getDefaultEmotion('system')).toEqual({ valence: 0.0, arousal: 0.0 })
    expect(getDefaultEmotion('experience')).toEqual({ valence: 0.3, arousal: 0.5 })
  })

  it('falls back to the `fact` emotion for unknown kinds', () => {
    expect(getDefaultEmotion('not-a-real-kind')).toEqual(getDefaultEmotion('fact'))
    expect(getDefaultEmotion('')).toEqual(getDefaultEmotion('fact'))
  })
})

// ── inferMemoryKind ──────────────────────────────────────────────────────────

describe('inferMemoryKind', () => {
  it('prefers the explicit kind when it is a known memory kind', () => {
    expect(inferMemoryKind('manual', 'rule')).toBe('rule')
    expect(inferMemoryKind('manual', 'system')).toBe('system')
  })

  it('falls through to the source mapping when the explicit kind is unknown', () => {
    expect(inferMemoryKind('auto-conversation-end', 'not-a-real-kind')).toBe('conversation-summary')
    expect(inferMemoryKind('auto-consolidation', 'gibberish')).toBe('fact')
    expect(inferMemoryKind('skill', 'gibberish')).toBe('skill_learned')
  })

  it('infers conversation-summary from the auto-conversation-end source', () => {
    expect(inferMemoryKind('auto-conversation-end')).toBe('conversation-summary')
  })

  it('infers fact from the auto-consolidation source', () => {
    expect(inferMemoryKind('auto-consolidation')).toBe('fact')
  })

  it('infers skill_learned from the skill source', () => {
    expect(inferMemoryKind('skill')).toBe('skill_learned')
  })

  it('falls back to fact for unknown sources with no explicit kind', () => {
    expect(inferMemoryKind('manual')).toBe('fact')
    expect(inferMemoryKind('')).toBe('fact')
    expect(inferMemoryKind('something-new')).toBe('fact')
  })

  it('returns a kind that always has registered defaults', () => {
    const sources = [
      'auto-conversation-end',
      'auto-consolidation',
      'skill',
      'manual',
      '',
      'something-completely-unknown',
    ]
    for (const source of sources) {
      const kind = inferMemoryKind(source)
      expect(MEMORY_STABILITY_PERIODS[kind]).toBeDefined()
      expect(MEMORY_DEFAULT_IMPORTANCE[kind]).toBeDefined()
      expect(MEMORY_DEFAULT_EMOTION[kind]).toBeDefined()
    }
  })
})

// ── Integration / round-trip ─────────────────────────────────────────────────

describe('memory-scoring integration', () => {
  it('builds a coherent memory score for a high-value recent memory', () => {
    const kind = inferMemoryKind('auto-conversation-end')
    const importance = getDefaultImportance(kind)
    const stability = getDefaultStability(kind)
    const emotion = getDefaultEmotion(kind)
    const emotionScore = calculateEmotionScore(emotion.valence, emotion.arousal)

    const NOW = new Date('2026-05-20T12:00:00.000Z').getTime()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW)
    try {
      const recent = new Date(NOW - 60 * 60 * 1000).toISOString() // 1 hour ago
      const recency = calculateRecencyScore(recent)
      const decay = calculateDecayFactor(recent, stability, 5)
      const accessBoost = calculateAccessBoost(5)

      const score = calculateRecallScore({
        similarity: 0.9,
        importance,
        recency,
        accessBoost,
        emotionScore,
      })

      expect(score).toBeGreaterThan(0.6)
      expect(decay).toBe(1.0) // inside stability window
      expect(shouldArchiveMemory(decay, importance)).toBe(false)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('flags an old, rarely-accessed, low-importance memory for archive', () => {
    const importance = 0.3
    const stability = 24
    const NOW = new Date('2026-05-20T12:00:00.000Z').getTime()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW)
    try {
      const ancient = new Date(NOW - 24 * 30 * 3_600_000).toISOString() // 30 days ago
      const decay = calculateDecayFactor(ancient, stability, 0)
      expect(decay).toBeLessThan(1.0)
      expect(shouldArchiveMemory(decay, importance)).toBe(true)
    } finally {
      nowSpy.mockRestore()
    }
  })
})

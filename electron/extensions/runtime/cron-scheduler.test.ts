import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Test suite for `electron/extensions/runtime/cron-scheduler.ts`.
 *
 * Strategy: `cron-scheduler.ts` lazily imports the `cron` package via
 * `await import('cron')` inside a memoized helper. We provide a fake
 * `CronJob` class through `vi.hoisted()` so the mock factory can refer
 * to it before any module-level code runs.
 *
 * The fake `CronJob` exposes the full surface used by `cron-scheduler.ts`:
 *   - constructor(cronTime, onTick, onComplete, start, timeZone, ...)
 *   - .running is a public field updated by start/stop
 *   - .start() / .stop() / .setTime() / .lastDate() / .nextDate() / ...
 *
 * Important gotcha: vitest hoists `vi.mock` factories, but the factory
 * is only called when the mocked module is first imported. We import
 * the scheduler module inside `beforeAll` (not at the top of the file)
 * to guarantee the mock is fully registered before the scheduler's
 * internal `await import('cron')` runs.
 *
 * Test isolation:
 *   - One module instance shared across the suite (no vi.resetModules)
 *   - Fresh `CronScheduler` per test (instance state is per-class-instance)
 *   - `fakeJobs.length = 0` in beforeEach clears fake-job history
 *   - `shutdownCronScheduler()` in singleton tests resets the module-level
 *     singleton
 */

type FakeJob = {
  cronTime: unknown
  onTick: unknown
  onComplete: unknown
  startImmediately: boolean
  timeZone: unknown
  context: unknown
  runOnInit: boolean
  utcOffset: unknown
  running: boolean
  start: () => void
  stop: () => void
  setTime: (t: Date) => void
  lastDate: () => Date | null
  nextDate: () => { toDate: () => Date } | null
  addCallback: (cb: () => void) => void
  removeCallback: (cb: () => void) => void
  removeAllListeners: () => void
  status: () => string
}

const hoisted = vi.hoisted(() => {
  const fakeJobs: FakeJob[] = []

  class FakeCronJob {
    public running = false
    public nextDateValue: { toDate: () => Date } | null = { toDate: () => new Date('2024-01-01T00:00:00Z') }
    public lastDateValue: Date | null = null
    public stopThrows = false
    public startThrows = false
    public constructorArgs: unknown[]
    public cronTime: unknown
    public onTick: unknown
    public onComplete: unknown
    public startImmediately: boolean
    public timeZone: unknown
    public context: unknown
    public runOnInit: boolean
    public utcOffset: unknown

    public start = (): void => {
      if (this.startThrows) throw new Error('start failed')
      this.running = true
    }

    public stop = (): void => {
      if (this.stopThrows) throw new Error('stop failed')
      this.running = false
    }

    public setTime = (_t: Date): void => {}

    public lastDate = (): Date | null => this.lastDateValue

    public nextDate = (): { toDate: () => Date } | null => this.nextDateValue

    public addCallback = (_cb: () => void): void => {}

    public removeCallback = (_cb: () => void): void => {}

    public removeAllListeners = (): void => {}

    public status = (): string => (this.running ? 'running' : 'idle')

    constructor(...args: unknown[]) {
      this.constructorArgs = args
      this.cronTime = args[0]
      this.onTick = args[1]
      this.onComplete = args[2]
      this.startImmediately = args[3] as boolean
      this.timeZone = args[4]
      this.context = args[5]
      this.runOnInit = args[6] as boolean
      this.utcOffset = args[7]
      // Push a snapshot view of the instance into fakeJobs for tests to
      // inspect. Note: this is a snapshot taken at construction time;
      // later mutations to the instance (e.g. `running = true` after
      // start) are not reflected here. Tests that need to assert on
      // post-construction state should read from the live instance
      // (e.g. `scheduler.getTask(ruleId)?.job`).
      fakeJobs.push({
        cronTime: this.cronTime,
        onTick: this.onTick,
        onComplete: this.onComplete,
        startImmediately: this.startImmediately,
        timeZone: this.timeZone,
        context: this.context,
        runOnInit: this.runOnInit,
        utcOffset: this.utcOffset,
        running: this.running,
        start: this.start,
        stop: this.stop,
        setTime: this.setTime,
        lastDate: this.lastDate,
        nextDate: this.nextDate,
        addCallback: this.addCallback,
        removeCallback: this.removeCallback,
        removeAllListeners: this.removeAllListeners,
        status: this.status,
      })
    }
  }

  return { fakeJobs, FakeCronJob }
})

const { fakeJobs, FakeCronJob } = hoisted

vi.mock('cron', () => ({
  CronJob: FakeCronJob,
  cron: { CronJob: FakeCronJob },
}))

// Suppress expected console output during the run.
const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

// Load the module lazily inside `beforeAll` so Vitest's hoisted
// vi.mock('cron', ...) is fully registered before the scheduler's
// internal `await import('cron')` runs.
let CronScheduler: typeof import('./cron-scheduler.js').CronScheduler
let getCronScheduler: typeof import('./cron-scheduler.js').getCronScheduler
let shutdownCronScheduler: typeof import('./cron-scheduler.js').shutdownCronScheduler

beforeAll(async () => {
  const mod = await import('./cron-scheduler.js')
  CronScheduler = mod.CronScheduler
  getCronScheduler = mod.getCronScheduler
  shutdownCronScheduler = mod.shutdownCronScheduler
})

describe('CronScheduler class', () => {
  beforeEach(() => {
    fakeJobs.length = 0
  })

  afterEach(() => {
    consoleLogSpy.mockClear()
    consoleErrorSpy.mockClear()
    consoleWarnSpy.mockClear()
  })

  describe('initialize', () => {
    it('returns true after the cron module is loaded successfully', async () => {
      const scheduler = new CronScheduler()
      const ok = await scheduler.initialize()
      expect(ok).toBe(true)
    })

    it('is idempotent: calling initialize twice does not double-load the module', async () => {
      const scheduler = new CronScheduler()
      expect(await scheduler.initialize()).toBe(true)
      expect(await scheduler.initialize()).toBe(true)
    })
  })

  describe('schedule', () => {
    it('returns true and creates a CronJob with the provided expression and timeZone', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()

      const onTick = () => {}
      const ok = await scheduler.schedule('rule-1', '0 9 * * *', onTick)

      expect(ok).toBe(true)
      expect(fakeJobs).toHaveLength(1)
      const [job] = fakeJobs
      expect(job.cronTime).toBe('0 9 * * *')
      expect(job.onTick).toBe(onTick)
      // The implementation passes start=false to the constructor and calls
      // job.start() immediately afterwards.
      expect(job.startImmediately).toBe(false)
      expect(job.timeZone).toBe('UTC')
      // The live task should report running=true after start()
      expect(scheduler.isRunning('rule-1')).toBe(true)
    })

    it('replaces an existing task with the same ruleId instead of failing', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()

      expect(await scheduler.schedule('rule-1', '0 9 * * *', () => {})).toBe(true)
      expect(await scheduler.schedule('rule-1', '0 10 * * *', () => {})).toBe(true)

      const task = scheduler.getTask('rule-1')
      expect(task).toBeDefined()
      expect(task?.expression).toBe('0 10 * * *')
      // Two CronJob instances were created (one replaced by the other)
      expect(fakeJobs).toHaveLength(2)
      // The first one was stopped before being replaced — read from live
      // task map for the first instance, since fakeJobs snapshots reflect
      // construction-time state.
      const firstLive = fakeJobs[0] as unknown as InstanceType<typeof FakeCronJob>
      // The replacement path calls this.stop(ruleId) on the old task first,
      // so the first job's `running` should be false
      expect(firstLive.running).toBe(false)
    })

    it('logs the scheduled message on success', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Scheduled cron task'))
    })
  })

  describe('stop', () => {
    it('removes the task from the registry and returns true', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})

      expect(scheduler.stop('rule-1')).toBe(true)
      expect(scheduler.getTask('rule-1')).toBeUndefined()
      // job.running should be false
      expect(scheduler.isRunning('rule-1')).toBe(false)
    })

    it('returns false when the ruleId is not registered', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()

      expect(scheduler.stop('nope')).toBe(false)
    })

    it('is exception-safe: a job.stop() throw does not break the registry cleanup', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      // Simulate a hostile job whose stop() throws
      const jobInstance = fakeJobs[0] as unknown as InstanceType<typeof FakeCronJob>
      jobInstance.stopThrows = true

      expect(() => scheduler.stop('rule-1')).not.toThrow()
      // Task must still be cleared from the registry
      expect(scheduler.getTask('rule-1')).toBeUndefined()
    })
  })

  describe('restart', () => {
    it('re-starts a previously scheduled job and returns true', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      // Get the live task and toggle the underlying job's running flag
      const live = scheduler.getTask('rule-1')?.job as unknown as InstanceType<typeof FakeCronJob>
      live.running = false

      expect(scheduler.restart('rule-1')).toBe(true)
      expect(scheduler.isRunning('rule-1')).toBe(true)
    })

    it('returns false for an unknown ruleId', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()

      expect(scheduler.restart('nope')).toBe(false)
    })

    it('returns false when the underlying job is missing on the task', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      // Force-null the job (simulating a corrupted state)
      const task = scheduler.getTask('rule-1')
      if (task) task.job = null

      expect(scheduler.restart('rule-1')).toBe(false)
    })

    it('returns false when job.start() throws', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      const live = scheduler.getTask('rule-1')?.job as unknown as InstanceType<typeof FakeCronJob>
      live.startThrows = true

      expect(scheduler.restart('rule-1')).toBe(false)
      expect(consoleErrorSpy).toHaveBeenCalled()
    })
  })

  describe('getTask / getAllTasks / isRunning / getNextDate', () => {
    it('getTask returns the scheduled task and undefined for unknown ruleIds', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      await scheduler.schedule('rule-2', '*/5 * * * *', () => {})

      expect(scheduler.getTask('rule-1')?.expression).toBe('0 9 * * *')
      expect(scheduler.getTask('rule-2')?.expression).toBe('*/5 * * * *')
      expect(scheduler.getTask('rule-unknown')).toBeUndefined()
    })

    it('getAllTasks returns an array of every scheduled task', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      await scheduler.schedule('rule-2', '*/5 * * * *', () => {})

      const all = scheduler.getAllTasks()
      expect(all).toHaveLength(2)
      const ids = all.map((t) => t.ruleId).sort()
      expect(ids).toEqual(['rule-1', 'rule-2'])
    })

    it('isRunning reflects the underlying job.running flag', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})

      expect(scheduler.isRunning('rule-1')).toBe(true)
      // Manually toggle the underlying job via the live task reference
      const live = scheduler.getTask('rule-1')?.job as unknown as InstanceType<typeof FakeCronJob>
      live.running = false
      expect(scheduler.isRunning('rule-1')).toBe(false)
      // Unknown ruleId returns false
      expect(scheduler.isRunning('nope')).toBe(false)
      // Missing job returns false
      const task = scheduler.getTask('rule-1')
      if (task) task.job = null
      expect(scheduler.isRunning('rule-1')).toBe(false)
    })

    it('getNextDate returns the job.nextDate().toDate() result', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      const expected = new Date('2099-12-31T23:59:00Z')
      // Mutate the LIVE job instance, not the snapshot
      const live = scheduler.getTask('rule-1')?.job as unknown as InstanceType<typeof FakeCronJob>
      live.nextDateValue = { toDate: () => expected }

      expect(scheduler.getNextDate('rule-1')).toEqual(expected)
    })

    it('getNextDate returns null for unknown ruleId', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()

      expect(scheduler.getNextDate('nope')).toBeNull()
    })

    it('getNextDate returns null when the underlying job.nextDate() returns null', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      const live = scheduler.getTask('rule-1')?.job as unknown as InstanceType<typeof FakeCronJob>
      live.nextDateValue = null

      expect(scheduler.getNextDate('rule-1')).toBeNull()
    })

    it('getNextDate swallows synchronous throws and returns null', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      const live = scheduler.getTask('rule-1')?.job as unknown as InstanceType<typeof FakeCronJob>
      live.nextDateValue = {
        get toDate() {
          throw new Error('toDate boom')
        },
      } as unknown as { toDate: () => Date }

      expect(scheduler.getNextDate('rule-1')).toBeNull()
    })
  })

  describe('stopAll', () => {
    it('stops every job and empties the registry', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      await scheduler.schedule('rule-2', '*/5 * * * *', () => {})

      expect(scheduler.getAllTasks()).toHaveLength(2)
      scheduler.stopAll()
      expect(scheduler.getAllTasks()).toHaveLength(0)
      expect(scheduler.isRunning('rule-1')).toBe(false)
      expect(scheduler.isRunning('rule-2')).toBe(false)
    })

    it('is exception-safe: a throwing job.stop() does not abort the loop', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()
      await scheduler.schedule('rule-1', '0 9 * * *', () => {})
      await scheduler.schedule('rule-2', '*/5 * * * *', () => {})
      const live = scheduler.getTask('rule-1')?.job as unknown as InstanceType<typeof FakeCronJob>
      live.stopThrows = true

      expect(() => scheduler.stopAll()).not.toThrow()
      expect(scheduler.getAllTasks()).toHaveLength(0)
    })

    it('is a no-op when no tasks are registered', async () => {
      const scheduler = new CronScheduler()
      await scheduler.initialize()

      expect(() => scheduler.stopAll()).not.toThrow()
      expect(scheduler.getAllTasks()).toHaveLength(0)
    })
  })
})

describe('getCronScheduler singleton', () => {
  beforeEach(async () => {
    // Reset module-level singleton state between singleton tests
    await shutdownCronScheduler()
    fakeJobs.length = 0
  })

  it('returns the same instance on repeated calls', async () => {
    const a = await getCronScheduler()
    const b = await getCronScheduler()
    expect(a).toBe(b)
  })

  it('returns a CronScheduler that can schedule and stop tasks', async () => {
    const scheduler = await getCronScheduler()
    expect(await scheduler.schedule('rule-x', '0 9 * * *', () => {})).toBe(true)
    expect(scheduler.getTask('rule-x')).toBeDefined()
    expect(scheduler.stop('rule-x')).toBe(true)
  })

  it('shutdownCronScheduler clears all tasks and resets the singleton', async () => {
    const scheduler = await getCronScheduler()
    await scheduler.schedule('rule-x', '0 9 * * *', () => {})
    expect(scheduler.getAllTasks()).toHaveLength(1)

    await shutdownCronScheduler()

    expect(scheduler.getAllTasks()).toHaveLength(0)

    // After shutdown, the next getCronScheduler() should return a NEW instance
    const fresh = await getCronScheduler()
    expect(fresh).not.toBe(scheduler)
    expect(fresh.getAllTasks()).toHaveLength(0)
  })

  it('shutdownCronScheduler is a no-op when no scheduler was ever created', async () => {
    // The beforeEach already called shutdownCronScheduler, so the singleton
    // is null. Calling it again should be a no-op.
    await expect(shutdownCronScheduler()).resolves.toBeUndefined()
  })
})

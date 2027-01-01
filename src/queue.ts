import { createHash, randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import {
  blocked,
  interval,
  observe,
  parseMetrics,
  type Pool,
  type Pressure,
  type Sample,
} from "./pressure.js"

export class CapacityError extends Error {}
export class QueueTimeout extends CapacityError {}
export type QueueStats = { queued: number; queueMs: number }
type Ticket = { id: string; seen: number; active: boolean }
type State = {
  tickets: Ticket[]
  pressure?: Pressure
  refreshing?: { id: string; at: number }
  failedAt?: number
}

// Independent OpenCode servers on this host share the same FIFO and leases.
// The transaction covers decisions only; never hold a database lock over network or model I/O.
export class Store {
  private constructor(
    private db: DatabaseSync,
    private key: string,
  ) {}

  static async open(
    pool: Pool,
    directory = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode-local-team"),
  ) {
    const { DatabaseSync } = await import("node:sqlite")
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(join(directory, "capacity.sqlite"))
    try {
      db.exec(
        "PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS pools (id TEXT PRIMARY KEY, state TEXT NOT NULL)",
      )
      return new Store(db, createHash("sha256").update(pool.url).digest("hex"))
    } catch (error) {
      db.close()
      throw error
    }
  }

  edit<T>(fn: (state: State) => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const row = this.db.prepare("SELECT state FROM pools WHERE id=?").get(this.key)
      const state: State = row ? JSON.parse(String(row.state)) : { tickets: [] }
      const value = fn(state)
      const next = JSON.stringify(state)
      if (row?.state !== next)
        this.db.prepare("INSERT OR REPLACE INTO pools VALUES (?,?)").run(this.key, next)
      this.db.exec("COMMIT")
      return value
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  close() {
    this.db.close()
  }
}

export async function scrape(pool: Pool, signal: AbortSignal): Promise<Sample> {
  const response = await fetch(pool.url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    redirect: "error",
    cache: "no-store",
  })
  if (!response.ok || !response.body) throw new Error("Metrics unavailable")
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (text.length > 1_000_000) throw new Error("Metrics response too large")
    }
    return parseMetrics(text + decoder.decode(), Date.now())
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// Refresh is claimed by just one ticket across all processes. Abandoned claims and
// leases expire so a killed CLI cannot strand other sessions.
function heartbeat(state: State, id: string, now: number, active: boolean) {
  state.tickets = state.tickets.filter((t) => now - t.seen < 30_000 || t.id === id)
  let ticket = state.tickets.find((t) => t.id === id)
  if (!ticket) {
    ticket = { id, seen: now, active }
    state.tickets.push(ticket)
  }
  if (now - ticket.seen >= 3000) ticket.seen = now
  const last = state.failedAt ?? state.pressure?.sample.at ?? 0
  if (now - last < interval || (state.refreshing && now - state.refreshing.at < 4000)) return false
  state.refreshing = { id, at: now }
  return true
}

function admit(state: State, id: string, pool: Pool) {
  const ticket = state.tickets.find((t) => !t.active)
  if (!ticket || ticket.id !== id) return "earlier assignments"
  if (state.failedAt) return "metrics unavailable"
  if (!state.pressure || state.refreshing || Date.now() - state.pressure.sample.at >= interval)
    return "refreshing metrics"
  const reason = blocked(pool, state.pressure, state.tickets.filter((t) => t.active).length)
  if (reason) return reason
  ticket.active = true
  state.pressure.starts++
  return undefined
}

export type Admission = {
  pool: Pool
  signal: AbortSignal
  stats: QueueStats
  status: (reason: string) => Promise<void>
  checkEndpoint?: () => Promise<void>
  directory?: string
}

export async function withSlot<T>(options: Admission, run: () => Promise<T>): Promise<T> {
  const { pool, signal, stats, status } = options
  signal.throwIfAborted()
  const store = await Store.open(pool, options.directory)
  const id = randomUUID()
  const started = Date.now()
  const deadline = started + pool.queueSeconds * 1000
  const stop = new AbortController()
  const monitor = AbortSignal.any([signal, stop.signal])
  let monitoring: Promise<void> | undefined
  let queued = false,
    admitted = false

  async function refresh() {
    if (!store.edit((state) => heartbeat(state, id, Date.now(), admitted))) return
    const scrapeSignal = admitted
      ? monitor
      : AbortSignal.any([monitor, AbortSignal.timeout(Math.max(1, deadline - Date.now()))])
    const sample = await scrape(pool, scrapeSignal).catch(() => undefined)
    store.edit((state) => {
      if (state.refreshing?.id !== id) return
      delete state.refreshing
      if (scrapeSignal.aborted) return
      if (!sample) {
        state.failedAt = Date.now()
        // Do not join two recovery windows across an outage.
        if (state.pressure) {
          state.pressure.healthy = 0
          state.pressure.sample.at = 0
        }
        return
      }
      state.pressure = observe(pool, sample, state.pressure)
      delete state.failedAt
    })
  }

  async function maintain() {
    while (!monitor.aborted) {
      await delay(interval, undefined, { signal: monitor })
      // A transient lock failure must not permanently stop renewal of a live worker.
      await refresh().catch(() => {})
    }
  }

  try {
    let lastReason = ""
    let nextCheck = started + interval
    for (;;) {
      signal.throwIfAborted()
      await refresh()
      if (options.checkEndpoint && Date.now() >= nextCheck) {
        await options.checkEndpoint()
        nextCheck = Date.now() + interval
      }
      signal.throwIfAborted()
      if (Date.now() >= deadline)
        throw new QueueTimeout(`Worker queue timed out: ${lastReason || "no fresh metrics"}`)
      const reason = store.edit((state) => admit(state, id, pool))
      if (!reason) break
      if (!queued) {
        queued = true
        stats.queued++
      }
      if (reason !== lastReason && reason !== "refreshing metrics") {
        lastReason = reason
        await status(`Queued: ${reason}`)
      }
      await delay(Math.min(250, Math.max(1, deadline - Date.now())), undefined, { signal })
    }
    admitted = true
    if (queued) stats.queueMs += Date.now() - started
    monitoring = maintain().catch(() => {})
    if (queued) await status("Admitted from queue")
    signal.throwIfAborted()
    return await run()
  } finally {
    if (queued && !admitted) stats.queueMs += Date.now() - started
    stop.abort()
    await monitoring
    try {
      store.edit((state) => {
        state.tickets = state.tickets.filter((t) => t.id !== id)
        if (state.refreshing?.id === id) delete state.refreshing
      })
    } finally {
      store.close()
    }
  }
}

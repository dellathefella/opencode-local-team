import { setTimeout as delay } from "node:timers/promises"
import type { Plugin } from "@opencode/plugin"
import type { Model, Settings } from "./policy.js"
import { interval } from "./pressure.js"
import { CapacityError, withSlot, type Admission } from "./queue.js"

export function outage(error: { type: string; status?: number }) {
  return error.status === undefined
    ? error.type === "provider.transport" || error.type === "provider.timeout"
    : [502, 503, 504].includes(error.status)
}

export class InferenceOffline extends Error {}
class EndpointOffline extends Error {}

function same(a: Model | undefined, b: Model) {
  return a?.providerID === b.providerID && a.id === b.id
}

// Health checks are independent of telemetry: a busy server, a missing counter,
// or a failed metrics scrape must never authorize bypassing the capacity queue.
export class Failover {
  private pending = new Map<string, Promise<boolean>>()
  private cooldown = new Map<string, number>()

  constructor(
    private config: Settings,
    private signal: AbortSignal,
  ) {}

  private async probe(provider: string) {
    const pool = this.config.pools.get(provider)!
    try {
      const response = await fetch(new URL("/health", pool.url), {
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(2000)]),
        cache: "no-store",
        redirect: "error",
      })
      if (!response.ok) {
        await response.body?.cancel()
        return false
      }
      const result = (await response.json()) as { status?: string }
      return result?.status === "ok"
    } catch {
      return false
    }
  }

  private async up(model: Model) {
    const id = model.providerID
    if ((this.cooldown.get(id) ?? 0) > Date.now()) return false
    let check = this.pending.get(id)
    if (!check) {
      check = this.probe(id).finally(() => this.pending.delete(id))
      this.pending.set(id, check)
    }
    return (await check) && (this.cooldown.get(id) ?? 0) <= Date.now()
  }

  private async choose(preferred: Model) {
    const { lead, worker } = this.config
    if (await this.up(preferred)) return preferred
    const other = preferred.providerID === lead.providerID ? worker : lead
    if (await this.up(other)) return other
  }

  // Only plugin-selected fallback sessions may act as leads on the worker model.
  async manages(ctx: Plugin.Context, sessionID: string, model: Model | undefined) {
    return (
      same(model, this.config.lead) ||
      (same(model, this.config.worker) && (await ctx.storage.get(`fallback-${sessionID}`)) === true)
    )
  }

  private async select(ctx: Plugin.Context, sessionID: string, current: Model, next: Model) {
    if (same(current, next)) return
    await ctx.session.switchModel({ sessionID, model: next })
    await ctx.storage.set(`fallback-${sessionID}`, same(next, this.config.worker))
  }

  async prompt(ctx: Plugin.Context, sessionID: string, agents: Set<string>) {
    const session = await ctx.session.get({ sessionID })
    if (
      session.parentID ||
      !agents.has(session.agent ?? "build") ||
      !session.model ||
      !(await this.manages(ctx, sessionID, session.model))
    )
      return
    const next = await this.choose(this.config.lead)
    if (next) await this.select(ctx, sessionID, session.model, next)
  }

  async register(ctx: Plugin.Context, agents: Set<string>, prefix: string) {
    // Send an unavailable result through OpenCode's retry path if even the
    // first request arrives during a complete outage. Don't block prompt intake.
    await ctx.session.hook("http.request", async (event) => {
      if (
        event.kind !== "primary" ||
        !agents.has(event.agent) ||
        event.response ||
        !(await this.manages(ctx, event.sessionID, event.model))
      )
        return
      const session = await ctx.session.get({ sessionID: event.sessionID })
      if (!session.parentID && !(await this.up(event.model)))
        event.response = Response.json({ error: { message: "Local inference offline" } }, { status: 503 })
    })
    await ctx.session.hook("retry", async (event) => {
      if (!outage(event.error)) return
      // A worker must relinquish its old pool ticket before switching servers.
      if (event.agent.startsWith(prefix)) {
        event.decision = { retry: false }
        return
      }
      const { sessionID, model } = event
      if (!agents.has(event.agent) || !(await this.manages(ctx, sessionID, model))) return
      const session = await ctx.session.get({ sessionID })
      // A default-model session can have no stored selection. The request's
      // resolved model is authoritative until the user explicitly switches.
      if (session.parentID || (session.model && !same(session.model, model))) return
      this.cooldown.set(model.providerID, Date.now() + 5000)
      for (;;) {
        this.signal.throwIfAborted()
        const next = await this.choose(this.config.lead)
        const current = await ctx.session.get({ sessionID })
        if (
          (current.model && !same(current.model, model)) ||
          current.time.busy !== session.time.busy ||
          current.time.idle !== session.time.idle ||
          current.outcome === "interrupted"
        )
          return
        if (next) {
          await this.select(ctx, sessionID, model, next)
          event.decision = { retry: true, delay: 100 }
          return
        }
        await delay(interval, undefined, { signal: this.signal })
      }
    })
  }

  async dispatch<T>(
    preferred: Model,
    admission: Omit<Admission, "pool"> & { stats: { failovers: number } },
    execute: (model: Model, interrupted: boolean) => Promise<T>,
  ): Promise<T> {
    const { signal, stats, status } = admission
    let failures = 0
    let suspended = false
    for (;;) {
      signal.throwIfAborted()
      const model = await this.choose(preferred)
      signal.throwIfAborted()
      if (!model) {
        if (!suspended) await status("Both endpoints offline; holding work until recovery")
        suspended = true
        await delay(interval, undefined, { signal })
        continue
      }
      if (suspended || model !== preferred || failures) await status(`Resuming on ${model.providerID}`)
      suspended = false
      const pool = this.config.pools.get(model.providerID)!
      const checkEndpoint = async () => {
        if (!(await this.up(model))) throw new EndpointOffline()
      }
      try {
        return await withSlot({ ...admission, pool, checkEndpoint }, async () => {
          if (model !== preferred) stats.failovers++
          return execute(model, failures > 0)
        })
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof EndpointOffline) continue
        if (!(error instanceof InferenceOffline)) throw error
        this.cooldown.set(model.providerID, Date.now() + 5000)
        if (++failures >= 4) throw new CapacityError("Repeated inference failures despite healthy endpoints")
      }
    }
  }
}

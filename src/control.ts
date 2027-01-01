import type { Generation } from "./generation.js"
import type { Model, Role } from "./policy.js"
import { CapacityError } from "./queue.js"
import type { Assignment, Stats } from "./workflow.js"

type Message = {
  type: string
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
  time?: { created: number; firstToken?: number; streamed?: number; completed?: number }
}

export function usage(messages: Message[]) {
  let input = 0,
    output = 0,
    reasoning = 0,
    cacheRead = 0,
    cacheWrite = 0,
    steps = 0
  let timedTokens = 0,
    decodeMs = 0,
    firstTokenMs: number | undefined
  for (const { type, tokens, time } of messages) {
    if (type !== "assistant" || !tokens) continue
    steps++
    input += tokens.input
    output += tokens.output
    reasoning += tokens.reasoning
    cacheRead += tokens.cache.read
    cacheWrite += tokens.cache.write
    const end = time?.streamed ?? time?.completed
    if (!time?.firstToken) continue
    firstTokenMs ??= Math.max(0, time.firstToken - time.created)
    const count = tokens.output + tokens.reasoning
    if (end && end > time.firstToken && count > 1) {
      timedTokens += count - 1
      decodeMs += end - time.firstToken
    }
  }
  return {
    steps,
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    ...(firstTokenMs !== undefined && { firstTokenMs }),
    ...(decodeMs && { decodeMs, tokensPerSecond: Math.round((timedTokens * 10000) / decodeMs) / 10 }),
  }
}

export class AgentRecord {
  readonly controller = new AbortController()
  readonly started = Date.now()
  state = "Waiting for admission"
  ended?: number
  attempts: { model: string; started: number; ended?: number; usage?: ReturnType<typeof usage> }[] = []
  constructor(
    readonly id: string,
    readonly role: Role,
    readonly settings: Generation,
    readonly assignment?: number,
  ) {}
  async execute<T>(model: Model, run: (record: (messages: Message[]) => void) => Promise<T>) {
    this.controller.signal.throwIfAborted()
    const attempt: (typeof this.attempts)[number] = {
      model: `${model.providerID}/${model.id}`,
      started: Date.now(),
    }
    this.attempts.push(attempt)
    this.state = "Running"
    try {
      return await run((messages) => {
        attempt.usage = usage(messages)
      })
    } finally {
      attempt.ended = Date.now()
    }
  }
  snapshot(now: number) {
    const elapsedMs = (this.ended ?? now) - this.started
    let runMs = 0
    const attempts = this.attempts.map(({ model, started, ended, usage }) => {
      const ms = (ended ?? now) - started
      runMs += ms
      return { model, runMs: ms, ...usage }
    })
    return {
      id: this.id,
      role: this.role,
      ...(this.assignment && { assignment: this.assignment }),
      state: this.state,
      ...this.settings,
      elapsedMs,
      runMs,
      waitMs: elapsedMs - runMs,
      attempts,
    }
  }
}

type Listener = { signal: AbortSignal; progress(update: { status: string }): Promise<void> }
type Result = { content: string; metadata: Record<string, unknown> }

// Only the lead session owns the controller. Tool calls can hand the same run
// back to that lead without retaining an expired tool signal or progress sink.
export class Control {
  private controller = new AbortController()
  readonly signal: AbortSignal
  readonly started = Date.now()
  readonly agents: AgentRecord[] = []
  private phase = "Checking permissions"
  private listener?: Listener
  private notify?: () => void
  private resume?: () => void
  private authorized = false
  private applying = false
  private pending = false
  private result?: { value: Result } | { error: unknown }
  private timer?: ReturnType<typeof setTimeout>
  reason?: string
  constructor(
    readonly mode: string,
    readonly stats: Stats,
    private interval: number,
    lifecycle: AbortSignal,
  ) {
    this.signal = AbortSignal.any([lifecycle, this.controller.signal])
    this.signal.addEventListener("abort", () => this.resume?.(), { once: true })
  }
  get finished() {
    return !!this.result
  }
  snapshot() {
    const now = Date.now()
    return {
      mode: this.mode,
      phase: this.reason ?? this.phase,
      elapsedMs: now - this.started,
      agents: this.agents.map((a) => a.snapshot(now)),
    }
  }
  summary(includeFinished = false) {
    const { mode, phase, elapsedMs, agents } = this.snapshot()
    const live = agents.filter((_, i) => !this.agents[i].ended)
    return [
      `${mode}: ${phase} (${Math.floor(elapsedMs / 1000)}s); ${live.length} active or queued, ${agents.length - live.length} finished`,
      ...(includeFinished ? agents : live).map((a) => {
        const last = a.attempts.at(-1)
        const tokens = last?.steps
          ? ` · ${last.input} in, ${last.output} out, ${last.reasoning} reasoning`
          : ""
        const speed = last?.tokensPerSecond ? ` · ~${last.tokensPerSecond} tok/s` : ""
        return `${a.id} ${a.role}${a.assignment ? ` #${a.assignment}` : ""}: ${a.state} ${last?.model ?? ""} · ${a.waitMs}ms waiting, ${a.runMs}ms running${tokens}${speed}`
      }),
    ].join("\n")
  }
  async display(status: string) {
    await this.listener?.progress({ status })
  }
  async progress(status: string, agent?: AgentRecord) {
    if (agent) agent.state = status
    else this.phase = status
    await this.listener?.progress({ status: agent ? `${agent.id} ${agent.role}: ${status}` : status })
  }
  stop(reason: string, target = "all") {
    if (this.finished || this.applying) return "Run is already finishing; applied edits cannot be undone."
    if (target === "all") {
      this.reason ??= reason
      this.controller.abort(new Error(this.reason))
      return this.reason
    }
    const agent = this.agents.find((a) => a.id === target && !a.ended)
    if (!agent) throw Error("No active worker with that ID in this session")
    agent.state = "Stopping"
    agent.controller.abort(new Error(reason))
    return `Stopping ${target}. ${agent.role === "scout" ? "Remaining work may continue." : "No partial patch will be applied."}`
  }
  async track(
    job: Assignment,
    settings: Generation,
    run: (job: Assignment, agent: AgentRecord) => Promise<string>,
  ) {
    const agent = new AgentRecord(`w${this.agents.length + 1}`, job.role, settings, job.assignment)
    this.agents.push(agent)
    const signal = AbortSignal.any([this.signal, agent.controller.signal])
    try {
      const report = await run({ ...job, signal, generation: settings }, agent)
      signal.throwIfAborted()
      agent.state = "Finished"
      return report
    } catch (error) {
      agent.state = signal.aborted ? "Cancelled" : "Failed"
      if (agent.controller.signal.aborted && !this.signal.aborted) {
        if (job.role === "scout") return `Scout ${agent.id} was cancelled; no research result.`
        throw new CapacityError(`Required ${job.role} ${agent.id} cancelled; patch blocked`)
      }
      throw error
    } finally {
      agent.ended = Date.now()
    }
  }
  private arm() {
    clearTimeout(this.timer)
    if (!this.authorized || !this.listener || this.applying || this.signal.aborted) return
    this.timer = setTimeout(() => this.checkpoint(), this.interval)
  }
  ready() {
    this.authorized = true
    this.arm()
    if (this.pending) this.checkpoint()
  }
  checkpoint() {
    if (this.applying || this.signal.aborted || this.finished) return
    this.pending = true
    if (this.authorized) this.notify?.()
  }
  async beforeApply() {
    if ((this.pending || !this.listener) && !this.signal.aborted)
      await new Promise<void>((resolve) => {
        this.resume = resolve
      })
    this.signal.throwIfAborted()
    this.applying = true
    clearTimeout(this.timer)
  }
  start(work: () => Promise<Result>) {
    const settle = (result: NonNullable<Control["result"]>) => {
      this.result = result
      this.notify?.()
    }
    void work().then(
      (value) => settle({ value }),
      (error) => settle({ error }),
    )
  }
  async wait(context: Listener) {
    if (this.listener) throw Error("Already waiting for this run")
    const stop = () => this.stop("Lead interrupted")
    if (context.signal.aborted) stop()
    context.signal.addEventListener("abort", stop, { once: true })
    this.listener = context
    this.pending = false
    this.resume?.()
    this.resume = undefined
    this.arm()
    try {
      if (!this.finished)
        await new Promise<void>((resolve) => {
          this.notify = resolve
        })
      if (this.result) {
        if ("error" in this.result) throw this.result.error
        return this.result.value
      }
      return {
        content: `Team still running. Call team_wait to continue or team_cancel to stop.\n${this.summary()}`,
        metadata: this.snapshot(),
      }
    } finally {
      clearTimeout(this.timer)
      this.listener = undefined
      this.notify = undefined
      context.signal.removeEventListener("abort", stop)
    }
  }
}

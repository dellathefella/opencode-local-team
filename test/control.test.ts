import test from "node:test"
import assert from "node:assert/strict"
import { Control, usage } from "../src/control.js"
import { flags, select, applyGeneration } from "../src/generation.js"
import { validatePlan, options } from "../src/policy.js"
import { newStats } from "../src/workflow.js"

const result = { content: "done", metadata: {} }
function fixture() {
  const ctl = new AbortController()
  const current = new Control("team", newStats(), 60000, ctl.signal)
  const context = { signal: ctl.signal, progress: async () => {} }
  const job = {
    role: "coder" as const,
    signal: ctl.signal,
    prompt: "private",
    directory: "private",
    files: ["a"],
  }
  return { current, context, job, ctl }
}

test("per-response caps respect user, role, assignment and provider limits", () => {
  const parsed = flags("--thinking high --max-tokens=5000 change a")
  assert.equal(parsed.text, "change a")
  const [task] = validatePlan([{ files: ["a"], goal: "edit", thinking: "low", maxTokens: 2048 }], 1)
  const value = select({ maxTokens: 4096 }, parsed.values, task)
  assert.deepEqual(value, { maxTokens: 2048, thinking: "high" })
  assert.deepEqual(select({ thinking: "medium" }, { thinking: "auto" }, task), {
    thinking: "low",
    maxTokens: 2048,
  })
  const opts = { maxTokens: 1024 }
  applyGeneration(opts, value)
  assert.deepEqual(opts, { maxTokens: 1024, reasoningEffort: "high" })
  for (const input of [
    "--thinking always task",
    "--max-tokens 1.5 task",
    "--max-tokens -4 task",
    "--thinking none",
  ])
    assert.throws(() => flags(input))
  assert.throws(() => options({ lead: "a/b", worker: "b/a", generation: { coder: { maxTokens: 0 } } }))
  assert.throws(() => validatePlan([{ files: [], goal: "read", thinking: "invalid" }], 1))
})

test("a checkpoint prevents application until the same run has a listener again", async () => {
  const { current, context } = fixture()
  const waiting = current.wait(context)
  current.ready()
  current.checkpoint()
  assert.match((await waiting).content, /team_wait/)
  let applied = false
  current.start(async () => {
    await current.beforeApply()
    applied = true
    return result
  })
  await Promise.resolve()
  assert.equal(applied, false)
  assert.deepEqual(await current.wait(context), result)
  assert.equal(applied, true)
})

test("cancelling a detached team prevents application and releases the gate", async () => {
  const { current, context } = fixture()
  current.start(async () => {
    await current.beforeApply()
    return result
  })
  current.stop("Cancelled by lead")
  await assert.rejects(current.wait(context), /Cancelled by lead/)
  assert.ok(current.signal.aborted)
})

test("individual cancellations are scoped and a required cancellation blocks the patch", async () => {
  const { current, job } = fixture()
  const pending = ({ signal }: typeof job) =>
    new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
  const first = current.track(job, {}, pending)
  const second = current.track({ ...job, role: "scout" }, {}, async ({ signal }) =>
    pending({ ...job, signal }),
  )
  assert.throws(() => current.stop("Stop", "w99"))
  current.stop("Stop", "w2")
  assert.match(await second, /no research result/)
  assert.equal(current.snapshot().agents[0].state, "Waiting for admission")
  current.stop("Stop", "w1")
  await assert.rejects(first, /patch blocked/)
  assert.equal(current.signal.aborted, false)
  assert.doesNotMatch(JSON.stringify(current.snapshot()), /private/)
})

test("usage only includes assistant steps with reported tokens; unknown speed stays unknown", () => {
  const tokens = { input: 10, output: 8, reasoning: 3, cache: { read: 2, write: 1 } }
  const simple = { type: "assistant", tokens }
  assert.equal(usage([simple]).tokensPerSecond, undefined)
  const counts = usage([
    { type: "user", tokens },
    simple,
    { ...simple, time: { created: 1000, firstToken: 1100, streamed: 1600 } },
  ])
  assert.deepEqual(counts, {
    steps: 2,
    input: 20,
    output: 16,
    reasoning: 6,
    cacheRead: 4,
    cacheWrite: 2,
    firstTokenMs: 100,
    decodeMs: 500,
    tokensPerSecond: 20,
  })
})

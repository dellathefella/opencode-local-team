import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { once } from "node:events"
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Failover, InferenceOffline, outage } from "../src/failover.js"
import { options } from "../src/policy.js"
import { QueueTimeout, Store } from "../src/queue.js"
import { newStats } from "../src/workflow.js"

const models = { lead: "main/lead", worker: "fast/worker", reader: "fast/greedy" }

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "team-failover-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  async function server() {
    const state = { up: true, metrics: true, waiting: 0 }
    const srv = createServer((req, res) => {
      if (req.url === "/health") return res.end(JSON.stringify({ status: state.up ? "ok" : "down" }))
      if (!state.metrics) return res.end("invalid")
      res.end(
        `limen_active_requests 0\nlimen_waiting_requests ${state.waiting}\nlimen_completion_tokens_total 0\n`,
      )
    })
    srv.listen(0, "127.0.0.1")
    await once(srv, "listening")
    t.after(() => {
      srv.close()
    })
    const addr = srv.address()
    assert.ok(addr && typeof addr !== "string")
    return { state, url: `http://127.0.0.1:${addr.port}/metrics`, slots: 4, minTps: 15, queueSeconds: 5 }
  }
  const [main, fast] = await Promise.all([server(), server()])
  const config = options({ ...models, failover: true, pools: { main: { ...main, maxWorkers: 1 }, fast } })
  const ctl = new AbortController()
  const router = new Failover(config, ctl.signal)
  const admission = { stats: newStats(), directory, signal: ctl.signal, status: async (_: string) => {} }
  return { router, config, ctl, admission, main: main.state, fast: fast.state }
}

test("failover is opt-in and only handles service outages", () => {
  assert.equal(options(models).failover, false)
  assert.throws(() => options({ ...models, failover: true }))
  assert.throws(() => options({ ...models, failover: "true" }))
  for (const status of [400, 401, 403, 404, 409, 429])
    assert.equal(outage({ status, type: "provider.internal" }), false)
  assert.equal(outage({ type: "provider.transport" }), true)
  assert.equal(outage({ type: "model.unavailable" }), false)
})

test("automatic lead switches back on recovery and leaves manual selection alone", async (t) => {
  const { config, router, main } = await fixture(t)
  const state = new Map()
  const session = { model: config.worker, agent: "build" }
  const ctx: any = {
    session: {
      get: async () => session,
      switchModel: async ({ model }: any) => {
        session.model = model
      },
    },
    storage: {
      get: (key: string) => state.get(key),
      set: (key: string, value: unknown) => state.set(key, value),
    },
  }
  const prompt = () => router.prompt(ctx, "s", new Set(["build"]))
  await prompt()
  assert.equal(session.model, config.worker)
  assert.equal(await router.manages(ctx, "s", config.worker), false)
  main.up = false
  session.model = config.lead
  await prompt()
  assert.equal(session.model, config.worker)
  assert.equal(await router.manages(ctx, "s", config.worker), true)
  main.up = true
  await prompt()
  assert.equal(session.model, config.lead)
  assert.equal(await router.manages(ctx, "s", config.worker), false)
})

test("offline workers use the lead pool, then return to the configured reader", async (t) => {
  const { config, router, fast, admission } = await fixture(t)
  fast.up = false
  const run = () => router.dispatch(config.reader, admission, async (m) => m.id)
  assert.equal(await run(), "lead")
  fast.up = true
  assert.equal(await run(), "greedy")
  assert.equal(admission.stats.failovers, 1)
})

test("both offline suspends a job, then resumes once without spending the queue budget", async (t) => {
  const { config, router, fast, main, admission } = await fixture(t)
  fast.up = main.up = false
  config.pools.get("fast")!.queueSeconds = 1
  let suspended = false
  admission.status = async (reason) => {
    if (reason.includes("Both endpoints")) {
      suspended = true
      fast.up = true
    }
  }
  assert.equal(await router.dispatch(config.reader, admission, async (m) => m.id), "greedy")
  assert.ok(suspended)
})

test("an outage while queued releases the old ticket and admits through the surviving pool", async (t) => {
  const { config, router, fast, admission } = await fixture(t)
  fast.waiting = 1
  admission.status = async (reason) => {
    if (reason.includes("backlog")) fast.up = false
  }
  await router.dispatch(config.worker, admission, async (m) => {
    assert.equal(m, config.lead)
    const old = await Store.open(config.pools.get("fast")!, admission.directory)
    try {
      assert.equal(
        old.edit((s) => s.tickets.length),
        0,
      )
    } finally {
      old.close()
    }
  })
})

test("metrics-only outage cannot bypass the queue or escalate", async (t) => {
  const { config, router, fast, admission } = await fixture(t)
  fast.metrics = false
  config.pools.get("fast")!.queueSeconds = 1
  await assert.rejects(
    router.dispatch(config.worker, admission, async () => assert.fail()),
    QueueTimeout,
  )
  assert.equal(admission.stats.failovers, 0)
})

test("only interrupted inference resumes, and cancellation stops a suspended worker", async (t) => {
  const { config, router, main, fast, ctl, admission } = await fixture(t)
  const seen: string[] = []
  await router.dispatch(config.worker, admission, async (m, interrupted) => {
    seen.push(m.id)
    if (!interrupted) throw new InferenceOffline()
  })
  assert.deepEqual(seen, ["worker", "lead"])
  await assert.rejects(
    router.dispatch(config.worker, admission, async () => {
      throw Error("permission denied")
    }),
    /permission denied/,
  )
  main.up = fast.up = false
  admission.status = async () => ctl.abort()
  await assert.rejects(
    router.dispatch(config.worker, admission, async () => assert.fail()),
    /abort/i,
  )
})

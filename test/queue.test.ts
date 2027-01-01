import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parsePools } from "../src/pressure.js"
import { QueueTimeout, Store, withSlot } from "../src/queue.js"
import { newStats } from "../src/workflow.js"

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "local-team-queue-"))
  const metrics = { running: 0, waiting: 0, tokens: 20, hits: 0, offline: false }
  const server = createServer((req, res) => {
    metrics.hits++
    if (metrics.offline) {
      res.writeHead(503)
      return res.end()
    }
    res.end(
      `limen_active_requests ${metrics.running}\nlimen_waiting_requests ${metrics.waiting}\nlimen_completion_tokens_total ${metrics.tokens}\n`,
    )
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.close()
    await rm(directory, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const url = `http://127.0.0.1:${address.port}/metrics`
  const pool = parsePools({ local: { url, slots: 4, minTps: 15, maxWorkers: 1, queueSeconds: 6 } }).get(
    "local",
  )!
  const ctl = new AbortController()
  const options = { pool, signal: ctl.signal, directory, status: async (_: string) => {}, stats: newStats() }
  async function tickets() {
    const store = await Store.open(pool, directory)
    try {
      return store.edit((s) => s.tickets)
    } finally {
      store.close()
    }
  }
  return { options, metrics, ctl, tickets }
}

test("an unavailable endpoint fails closed and frees the ticket", async (t) => {
  const { options, metrics, tickets } = await fixture(t)
  metrics.offline = true
  options.pool.queueSeconds = 1
  await assert.rejects(
    withSlot(options, async () => assert.fail("worker should not start")),
    QueueTimeout,
  )
  assert.deepEqual(await tickets(), [])
  assert.equal(options.stats.queued, 1)
  assert.ok(options.stats.queueMs >= 950)
})

test("queue cancellation and worker errors release their tickets; abandoned entries expire", async (t) => {
  const { options, metrics, tickets, ctl } = await fixture(t)
  metrics.waiting = 3
  const store = await Store.open(options.pool, options.directory)
  store.edit((s) => s.tickets.push({ id: "crashed", active: true, seen: Date.now() - 31_000 }))
  options.status = async (reason) => {
    assert.match(reason, /backlog/)
    ctl.abort()
  }
  await assert.rejects(
    withSlot(options, async () => assert.fail("cancelled job started")),
    /abort/i,
  )
  assert.deepEqual(await tickets(), [])
  metrics.waiting = 0
  store.edit((s) => {
    delete s.pressure
  })
  store.close()
  await assert.rejects(
    withSlot({ ...options, signal: new AbortController().signal }, async () => {
      throw Error("worker failed")
    }),
    /worker failed/,
  )
  assert.deepEqual(await tickets(), [])
})

test(
  "separate CLI processes honor a shared slot while telemetry still reports idle",
  { timeout: 12000 },
  async (t) => {
    const { options, tickets } = await fixture(t)
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
    import {withSlot} from "./src/queue.ts"
    const [pool, directory] = JSON.parse(process.argv[1])
    await withSlot({pool, directory, stats:{queued:0, queueMs:0}, signal:new AbortController().signal,
      status:async()=>{}}, async () => {
        process.send("admitted")
        await new Promise(resolve => process.once("message", resolve))
      })
    process.disconnect()
  `,
        JSON.stringify([options.pool, options.directory]),
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    )
    t.after(() => {
      if (child.exitCode === null) child.kill()
    })
    const exit = once(child, "exit")
    assert.equal((await once(child, "message"))[0], "admitted")
    let released = false
    options.status = async (reason) => {
      if (released) return
      assert.match(reason, /occupied slots/)
      assert.deepEqual(
        (await tickets()).map((t) => t.active),
        [true, false],
      )
      released = true
      child.send("release")
    }
    const result = await withSlot(options, async () => {
      assert.ok(released)
      assert.equal((await tickets()).length, 1)
      return "ok"
    })
    assert.equal(result, "ok")
    assert.equal((await exit)[0], 0)
    assert.equal(options.stats.queued, 1)
    assert.deepEqual(await tickets(), [])
  },
)

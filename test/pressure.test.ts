import test from "node:test"
import assert from "node:assert/strict"
import { blocked, observe, parseMetrics, parsePools } from "../src/pressure.js"

const settings = { url: "http://localhost:9000/metrics", slots: 12, reserve: 2, minTps: 15, resumeTps: 20 }
const pool = parsePools({ test: settings }).get("test")!
const sample = (at: number, tokens: number, running = 4) => ({
  at,
  tokens,
  running,
  decoding: running,
  waiting: 0,
  kv: 0,
})

test("validates pools and keeps routing opt-in", () => {
  assert.equal(parsePools(undefined).size, 0)
  assert.equal(pool.startWorkers, 3)
  assert.equal(pool.maxWorkers, 10)
  for (const invalid of [
    { slots: 0 },
    { slots: 1.5 },
    { reserve: 12 },
    { maxWorkers: 11 },
    { minTps: NaN },
    { startWorkers: 0 },
    { resumeTps: 15 },
    { url: "file:///metrics" },
    { url: "http://example.org/?key=abc" },
    { kvLimit: 95 },
    { queueSeconds: -1 },
  ])
    assert.throws(() => parsePools({ worker: { ...settings, ...invalid } }))
})

test("reads Limen and MLX-Serve counters without double-counting aliases or prefill", () => {
  const limen = parseMetrics(
    `# TYPE limen_completion_tokens_total counter
limen_completion_tokens_total 123
limen_active_requests 2
limen_waiting_requests 1
vllm:generation_tokens_total 123
vllm:num_requests_running 2
vllm:kv_cache_usage_perc 0.31`,
    10,
  )
  assert.deepEqual(limen, { at: 10, running: 2, waiting: 1, decoding: 2, kv: 0.31, tokens: 123 })
  const mlx = parseMetrics(
    `vllm:num_requests_running 3
vllm:num_requests_waiting 0
mlx_serve:requests_prefilling 1
mlx_serve:generation_tokens_decoded_total 142
mlx_serve:generation_tokens_live 120
vllm:generation_tokens_total 100`,
    10,
  )
  assert.equal(mlx.decoding, 2)
  assert.equal(mlx.tokens, 142)
  assert.throws(() => parseMetrics("vllm:num_requests_running 0", 10))
  assert.throws(() =>
    parseMetrics("limen_active_requests 1\nlimen_waiting_requests 0\nlimen_completion_tokens_total NaN", 10),
  )
})

test("healthy aggregate can hide slow streams; require two consecutive healthy windows to resume", () => {
  let p = observe(pool, sample(0, 10))
  assert.match(blocked(pool, p, 0)!, /measuring/)
  p = observe(pool, sample(1000, 50), p)
  assert.equal(p.tps, 10)
  assert.equal(p.paused, true)
  assert.match(blocked(pool, p, 0)!, /recovering/)
  p = observe(pool, sample(2000, 130), p)
  assert.ok(p.paused)
  p = observe(pool, sample(3000, 200), p)
  assert.equal(p.healthy, 0)
  assert.ok(p.paused)
  p = observe(pool, sample(4000, 300), p)
  assert.ok(p.paused)
  p = observe(pool, sample(5000, 400), p)
  assert.equal(blocked(pool, p, 4), undefined)
  assert.ok(blocked(pool, { ...p, starts: 1 }, 0))
  assert.equal(blocked(pool, p, 5), "gradual ramp-up")
  p = observe(pool, sample(6000, 520), p)
  assert.equal(p.limit, 6)
})

test("idle drain permits one probe; restarts, prefill and stale counters do not count as recovery", () => {
  const busy = observe(pool, sample(0, 100))
  const stalled = observe(pool, sample(1000, 100), busy)
  assert.equal(stalled.tps, 0)
  assert.ok(stalled.paused)
  for (const next of [sample(2000, 0), sample(12000, 1000), { ...sample(2000, 1000), decoding: 0 }]) {
    const p = observe(pool, next, stalled)
    assert.equal(p.tps, undefined)
    assert.ok(p.paused)
  }
  const draining = observe(pool, sample(2000, 124, 0), stalled)
  assert.ok(blocked(pool, draining, 0))
  const idle = observe(pool, sample(3000, 124, 0), draining)
  assert.equal(blocked(pool, idle, 0), undefined)
  assert.ok(blocked(pool, idle, 1))
})

test("backlog, cache, server occupancy and outstanding admissions gate starts independently", () => {
  const p = observe(pool, sample(0, 0, 0))
  assert.equal(blocked(pool, p, 0), undefined)
  assert.ok(blocked(pool, p, 3))
  assert.ok(blocked(pool, { ...p, starts: 3 }, 0))
  const s = p.sample
  for (const override of [{ waiting: 1 }, { kv: 0.96 }, { running: 10 }])
    assert.ok(blocked(pool, { ...p, sample: { ...s, ...override }, tps: 80 }, 0))
  assert.ok(blocked(pool, { ...p, sample: { ...s, running: 9 }, starts: 1, tps: 80 }, 0))
})

export type Pool = {
  url: string
  slots: number
  reserve: number
  maxWorkers: number
  startWorkers: number
  minTps: number
  resumeTps: number
  kvLimit: number
  queueSeconds: number
}

export function parsePools(value: unknown): Map<string, Pool> {
  const result = new Map<string, Pool>()
  if (value === undefined) return result
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("pools must map provider IDs to capacity settings")
  for (const [provider, entry] of Object.entries(value)) {
    if (!entry || typeof entry !== "object" || typeof entry.url !== "string")
      throw new Error(`Missing metrics URL for ${provider}`)
    const url = new URL(entry.url)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error("Use an HTTP(S) metrics URL without credentials, query or fragment")
    const num = (key: string, min: number, max: number, fallback?: number, integer = true) => {
      const n = entry[key] ?? fallback
      if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n)))
        throw new Error(`Invalid ${provider}.${key}`)
      return n as number
    }
    const slots = num("slots", 1, 65536)
    const reserve = num("reserve", 0, slots - 1, 0)
    const maxWorkers = num("maxWorkers", 1, slots - reserve, slots - reserve)
    const minTps = num("minTps", 0.01, 1e6, undefined, false)
    const resumeTps = num("resumeTps", minTps, 1e7, minTps * 1.25, false)
    if (resumeTps <= minTps) throw new Error("resumeTps must exceed minTps")
    result.set(provider, {
      url: url.href,
      slots,
      reserve,
      maxWorkers,
      minTps,
      resumeTps,
      startWorkers: num("startWorkers", 1, maxWorkers, Math.min(3, maxWorkers)),
      kvLimit: num("kvLimit", 0.01, 1, 0.95, false),
      queueSeconds: num("queueSeconds", 1, 3600, 300),
    })
  }
  return result
}

export type Sample = {
  at: number
  tokens: number
  running: number
  waiting: number
  decoding: number
  prefilling: number
  prefillRemaining: number
  prefillTotal?: number
  kv: number
}

// Prefer live counters to totals that some servers update only when a request ends.
export function parseMetrics(text: string, at: number): Sample {
  const values = new Map<string, number>()
  for (const line of text.split("\n")) {
    const match = /^([\w:]+)(?:\{.*\})?\s+(\S+)/.exec(line)
    if (!match) continue
    const [, key, raw] = match
    const n = Number(raw)
    const previous = values.get(key) ?? 0
    values.set(key, key.endsWith("_usage_perc") ? Math.max(previous, n) : previous + n)
  }
  const running = values.get("vllm:num_requests_running") ?? values.get("limen_active_requests")
  const waiting = values.get("vllm:num_requests_waiting") ?? values.get("limen_waiting_requests")
  const tokens =
    values.get("mlx_serve:generation_tokens_decoded_total") ??
    values.get("mlx_serve:generation_tokens_live") ??
    values.get("limen_completion_tokens_total") ??
    values.get("vllm:generation_tokens_total")
  // Limen publishes both its own gauges and an MLX-Serve compatibility alias.
  const prefilling =
    values.get("limen_requests_prefilling") ?? values.get("mlx_serve:requests_prefilling") ?? 0
  const decoding = values.get("limen_requests_decoding") ?? Math.max(0, (running ?? 0) - prefilling)
  const expected = values.get("mlx_serve:prefill_tokens_expected") ?? 0
  const forwarded = values.get("mlx_serve:prefill_tokens_live") ?? 0
  const prefillRemaining = values.get("limen_prefill_tokens_remaining") ?? Math.max(0, expected - forwarded)
  const prefillTotal =
    values.get("limen_prefill_tokens_total") ?? values.get("mlx_serve:prefill_tokens_total")
  const kv = values.get("vllm:kv_cache_usage_perc") ?? values.get("vllm:gpu_cache_usage_perc") ?? 0
  if (
    running === undefined ||
    waiting === undefined ||
    tokens === undefined ||
    ![
      running,
      waiting,
      tokens,
      prefilling,
      decoding,
      expected,
      forwarded,
      prefillRemaining,
      prefillTotal ?? 0,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    decoding > running ||
    !Number.isFinite(kv) ||
    kv < 0 ||
    kv > 1
  )
    throw new Error("Incomplete inference metrics")
  return { running, waiting, tokens, at, decoding, prefilling, prefillRemaining, prefillTotal, kv }
}

export const interval = 1500
export type Pressure = {
  sample: Sample
  tps?: number
  paused: boolean
  prefillWindow: boolean
  healthy: number
  limit: number
  starts: number
  burst: number
}

function inPrefill(sample: Sample) {
  return sample.prefilling > 0 || sample.prefillRemaining > 0
}

export function observe(pool: Pool, sample: Sample, previous?: Pressure): Pressure {
  const last = previous?.sample
  const gap = last ? sample.at - last.at : 0
  const continuous = last && gap > 0 && gap <= 4 * interval && sample.tokens >= last.tokens
  // A short prefill can begin and finish entirely between scrapes. Neither a
  // mixed interval nor the interval containing the last chunk measures pure decode.
  const prefillWindow =
    inPrefill(sample) || Boolean(continuous && (inPrefill(last) || last.prefillTotal !== sample.prefillTotal))
  const state: Pressure = {
    sample,
    prefillWindow,
    starts: 0,
    burst: continuous && previous?.prefillWindow ? 1 : pool.startWorkers,
    paused: previous?.paused ?? false,
    healthy: 0,
    limit: continuous ? Math.min(previous!.limit, pool.maxWorkers) : pool.startWorkers,
  }
  // Freeze the existing slowdown latch and limit. A clean sample becomes the
  // baseline for the next interval, without counting as a recovery observation.
  if (prefillWindow) return state
  if (!sample.running) {
    // No decode speed exists on an empty server. After a drain, try just one real assignment.
    state.limit = state.paused ? 1 : Math.min(state.limit, pool.startWorkers)
    if (state.paused) state.burst = 1
    if (continuous && !last.running && !last.waiting && !sample.waiting) state.paused = false
    return state
  }
  if (!continuous || !last.decoding || !sample.decoding) return state
  const active = (last.decoding + sample.decoding) / 2
  state.tps = ((sample.tokens - last.tokens) * 1000) / (gap * active)
  if (state.tps < pool.minTps) {
    state.paused = true
    state.limit = 1
  } else if (state.tps >= pool.resumeTps && !sample.waiting && sample.kv < pool.kvLimit) {
    state.healthy = (previous?.healthy ?? 0) + 1
    if (state.paused) {
      if (state.healthy >= 2) {
        state.paused = false
        state.burst = 1
        state.limit = Math.min(pool.maxWorkers, sample.running + 1)
      }
    } else {
      state.burst = Math.min(state.burst, 2)
      state.limit = Math.min(pool.maxWorkers, state.limit + 2, sample.running + 2)
    }
  }
  return state
}

export function blocked(pool: Pool, pressure: Pressure, held: number): string | undefined {
  const { sample, paused, tps, starts, limit } = pressure
  if (inPrefill(sample))
    return sample.prefillRemaining
      ? `prompt prefill (${sample.prefillRemaining} tokens remaining)`
      : "prompt prefill"
  if (pressure.prefillWindow) return "waiting for a clean interval after prefill"
  if (sample.waiting) return "server backlog"
  if (sample.kv >= pool.kvLimit) return "KV cache pressure"
  if (Math.max(held, sample.running + starts) >= pool.slots - pool.reserve || held >= pool.maxWorkers)
    return "reserved or occupied slots"
  if (paused) return tps === undefined ? "waiting for recovery" : `recovering (${tps.toFixed(1)} tok/s)`
  if (sample.running && tps === undefined) return "measuring decode speed"
  if (held >= limit || starts >= pressure.burst) return "gradual ramp-up"
  return undefined
}

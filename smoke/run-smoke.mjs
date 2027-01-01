// Smoke harness for the local-team plugin (Node >= 22, stdlib only).
//
//   node smoke/run-smoke.mjs [--mock-only|--basic|--plugin|--all] [--keep]
//
// Default --all: mock self-check, ordinary chat, then the full team workflow.
// Each CLI scenario uses temporary HOME/XDG dirs and a fresh git project,
// a loopback-only mock server, and `opencode run --standalone --format json --auto`.
// No live configuration or real
// inference. Env: OPENCODE_BIN, SMOKE_TIMEOUT_MS (default 120000),
// SMOKE_KEEP=1 to keep temp trees.
//
// Exit codes: 0 pass, 1 assertion/run failure, 2 blocker (missing build).

import { spawn, execFile } from "node:child_process"
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createMockServer, mockBaseUrl } from "./mock-server.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const OPENCODE_BIN = process.env.OPENCODE_BIN || "opencode"
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS || 120000)
const KEEP = process.argv.includes("--keep") || process.env.SMOKE_KEEP === "1"
const MODE = (
  process.argv.find((a) => ["--mock-only", "--basic", "--plugin", "--all"].includes(a)) || "--all"
).slice(2)

const PROMPT = "Implement a feature across multiple files: change hello.txt to world and update the test."
const PLUGIN_OPTIONS = { lead: "mock/lead", worker: "mock/worker", auto: true, check: ["node", "check.js"] }

function fail(msg) {
  throw new Error(msg)
}
function check(cond, msg) {
  if (!cond) fail(msg)
}

const execFileP = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) =>
      err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout, stderr }),
    )
  })

async function git(cwd, ...args) {
  return (
    await execFileP("git", ["-c", "user.email=smoke@example.invalid", "-c", "user.name=smoke", ...args], {
      cwd,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    })
  ).stdout
}

async function makeFixture({ withPlugin, baseUrl, secondUrl, pluginOptions }) {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-local-team-smoke-"))
  const home = path.join(root, "home")
  const xdg = {
    config: path.join(root, "xdg", "config"),
    data: path.join(root, "xdg", "data"),
    state: path.join(root, "xdg", "state"),
    cache: path.join(root, "xdg", "cache"),
  }
  const project = path.join(root, "project")
  for (const d of [home, xdg.config, xdg.data, xdg.state, xdg.cache, project])
    await mkdir(d, { recursive: true })

  await writeFile(path.join(project, "hello.txt"), "hello\n")
  await writeFile(
    path.join(project, "check.js"),
    [
      "import { readFileSync } from 'node:fs';",
      "const v = readFileSync('hello.txt', 'utf8').trim();",
      "if (v !== 'world') { console.error('expected world, got ' + JSON.stringify(v)); process.exit(1); }",
      "console.log('check ok');",
      "",
    ].join("\n"),
  )
  await git(project, "init", "-b", "main")
  await git(project, "add", "-A")
  await git(project, "commit", "-m", "smoke fixture")

  const config = {
    $schema: "https://opencode.ai/config.json",
    update: "disable",
    model: "mock/lead",
    providers: {
      mock: {
        name: "Mock",
        env: ["MOCK_API_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: baseUrl },
        models: {
          lead: { name: "Mock Lead", limit: { context: 128000, output: 16000 } },
          worker: { name: "Mock Worker", limit: { context: 128000, output: 16000 } },
        },
      },
    },
  }
  if (withPlugin) {
    const pools = {
      mock: {
        url: new URL("/metrics", baseUrl).href,
        slots: 8,
        reserve: 1,
        minTps: 15,
        resumeTps: 20,
        queueSeconds: 15,
      },
    }
    config.plugins = [{ package: REPO_ROOT, options: { ...PLUGIN_OPTIONS, pools } }]
    Object.assign(config.plugins[0].options, pluginOptions)
    if (secondUrl) {
      config.providers.mock.package = "aisdk:@ai-sdk/openai-compatible"
      config.providers.alt = { ...config.providers.mock, name: "Alternate", settings: { baseURL: secondUrl } }
      pools.alt = { ...pools.mock, url: new URL("/metrics", secondUrl).href }
      pools.mock.maxWorkers = 1
      Object.assign(config.plugins[0].options, { failover: true, worker: "alt/worker" })
    }
  }
  await mkdir(path.join(xdg.config, "opencode"), { recursive: true })
  await writeFile(path.join(xdg.config, "opencode", "opencode.json"), JSON.stringify(config, null, 2))

  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: xdg.config,
    XDG_DATA_HOME: xdg.data,
    XDG_STATE_HOME: xdg.state,
    XDG_CACHE_HOME: xdg.cache,
    MOCK_API_KEY: "smoke-dummy-key",
    GIT_CONFIG_NOSYSTEM: "1",
    NO_COLOR: "1",
    TERM: "dumb",
  }
  return { root, home, xdg, project, env }
}

function runOpencode({ project, env, prompt, model, fixedTitle }) {
  return new Promise((resolve) => {
    const child = spawn(
      OPENCODE_BIN,
      [
        "run",
        "--standalone",
        "--format",
        "json",
        "--auto",
        ...(model ? ["--model", model] : []),
        ...(fixedTitle ? ["--title", "Smoke"] : []),
        prompt,
      ],
      { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] },
    )
    let stdout = "",
      stderr = "",
      timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, TIMEOUT_MS)
    child.stdout.on("data", (c) => {
      stdout += c
    })
    child.stderr.on("data", (c) => {
      stderr += c
    })
    child.on("error", (err) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr, timedOut, error: String(err) })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

async function testMockOnly() {
  const server = createMockServer()
  try {
    await new Promise((r) => server.once("listening", r))
    const base = mockBaseUrl(server)
    const models = await (await fetch(`${base}/models`)).json()
    check(
      models.data?.some((m) => m.id === "lead"),
      "mock /v1/models missing lead",
    )
    const post = (body) =>
      fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    const nonStream = await (
      await post({
        model: "lead",
        stream: false,
        messages: [{ role: "user", content: PROMPT }],
      })
    ).json()
    check(
      nonStream.choices?.[0]?.message?.tool_calls?.[0]?.function?.name === "local_team",
      `mock non-stream lead did not call local_team: ${JSON.stringify(nonStream).slice(0, 300)}`,
    )
    const sse = await post({
      model: "worker",
      stream: true,
      messages: [
        { role: "system", content: "ROLE:CODER" },
        { role: "user", content: "edit hello.txt" },
      ],
    })
    const sseText = await sse.text()
    check(sse.headers.get("content-type")?.includes("text/event-stream"), "mock stream not SSE")
    check(
      sseText.includes('"name":"edit"') &&
        sseText.includes("hello") &&
        sseText.includes("world") &&
        sseText.includes("[DONE]"),
      `mock SSE coder edit malformed: ${sseText.slice(0, 300)}`,
    )
    console.log("PASS mock-only (non-stream local_team + SSE edit)")
  } finally {
    server.close()
  }
}

async function runScenario({
  name,
  withPlugin,
  prompt,
  model,
  expectInStdout,
  expectRequests,
  verify,
  pluginOptions,
}) {
  const server = createMockServer()
  let fixture
  try {
    await new Promise((r) => server.once("listening", r))
    fixture = await makeFixture({ withPlugin, baseUrl: mockBaseUrl(server), pluginOptions })
    const result = await runOpencode({ project: fixture.project, env: fixture.env, prompt, model })
    check(!result.timedOut, `${name}: opencode timed out after ${TIMEOUT_MS}ms`)
    check(
      result.code === 0,
      `${name}: opencode exit ${result.code}\nstdout: ${result.stdout.slice(-2000)}\nstderr: ${result.stderr.slice(-2000)}`,
    )
    for (const needle of expectInStdout) {
      check(
        result.stdout.includes(needle),
        `${name}: stdout missing ${JSON.stringify(needle)}\nstdout: ${result.stdout.slice(-2000)}`,
      )
    }
    for (const pred of expectRequests) {
      check(
        server.requests.some(pred),
        `${name}: expected mock request not seen (${pred.name || "predicate"})`,
      )
    }
    await verify?.(fixture, server.requests)
    if (!server.requests.some((r) => r.decision.name === "local_team"))
      check(server.scrapes === 0, "direct mode should never scrape the metrics endpoint")
    console.log(`PASS ${name} (mock requests: ${server.requests.length})`)
  } catch (err) {
    console.error(
      `mock decisions: ${server.requests.map((r) => `${r.model} stream=${r.stream} -> ${JSON.stringify(r.decision)}`).join("\n  ")}`,
    )
    for (const [i, r] of server.requests.entries()) {
      console.error(
        `  req#${i} ${r.model} roles=${(r.body.messages ?? []).map((m) => m.role).join(",")} ` +
          `toolCalls=${JSON.stringify((r.body.messages ?? []).filter((m) => m.role === "tool" || m.role === "function").map((m) => ({ role: m.role, name: m.name, content: String(m.content ?? "").slice(0, 160) })))}))`,
      )
    }
    throw err
  } finally {
    server.close()
    if (KEEP && fixture) console.log("Kept fixture:", fixture.root)
    else if (fixture) await rm(fixture.root, { recursive: true, force: true })
  }
}

async function testBasic() {
  await runScenario({
    name: "basic (no plugin, ordinary question)",
    withPlugin: false,
    prompt: "What is 2 + 2? Answer with just the number.",
    model: "mock/lead",
    expectInStdout: ["4"],
    expectRequests: [(r) => r.decision?.kind === "text" && r.decision.content === "4"],
  })
}

async function testPlugin() {
  const entry = path.join(REPO_ROOT, "dist", "index.js")
  try {
    await access(entry)
  } catch {
    const msg = `BLOCKER: plugin build missing: ${entry} (run: npm run build)`
    console.error(msg)
    process.exit(2)
  }
  await runScenario({
    name: "plugin (ordinary chat)",
    withPlugin: true,
    prompt: "What is 2 + 2? Answer with just the number.",
    model: "mock/lead",
    expectInStdout: ["4"],
    expectRequests: [(r) => r.decision.content === "4"],
    verify: async (_, requests) => {
      check(
        requests.every(
          (r) => r.model === "lead" && !r.body.tools?.some((t) => t.function.name === "local_team"),
        ),
        "ordinary chat exposed local_team or called a worker",
      )
    },
  })
  await runScenario({
    name: "plugin (solo override)",
    withPlugin: true,
    prompt: "/solo Implement a feature across multiple files: solo override example.",
    model: "mock/lead",
    expectInStdout: ["SOLO-OK"],
    expectRequests: [(r) => r.decision.content === "SOLO-OK"],
    verify: async (_, requests) => {
      check(
        requests.every(
          (r) => r.model === "lead" && !r.body.tools?.some((t) => t.function.name === "local_team"),
        ),
        "solo override exposed local_team or called a worker",
      )
      check(
        requests.some((r) => r.body.tools?.some((t) => t.function.name === "shell")),
        "solo lost normal tools",
      )
    },
  })
  await runScenario({
    name: "plugin (lead cancels queued work)",
    prompt: "/swarm --thinking high --max-tokens 4096 " + PROMPT + " Cancel checkpoint.",
    pluginOptions: { checkInSeconds: 1 },
    withPlugin: true,
    model: "mock/lead",
    expectInStdout: ["Cancelled by orchestrator", "FINISHED"],
    expectRequests: [(r) => r.decision.name === "team_cancel"],
    async verify({ project }, requests) {
      check(!requests.some((r) => r.model === "worker"), "queued worker leaked")
      check((await git(project, "status", "--porcelain")) === "", "cancelled edit applied")
    },
  })
  await runScenario({
    name: "plugin (local_team)",
    withPlugin: true,
    pluginOptions: { checkInSeconds: 3, generation: { scout: { maxTokens: 1234 } } },
    prompt: "/team --thinking high --max-tokens 4096 " + PROMPT,
    model: "mock/lead",
    expectInStdout: ["FINISHED", "Applied reviewed, tested edits"],
    expectRequests: [
      function local_team_call(r) {
        return r.decision?.kind === "tool" && r.decision.name === "local_team"
      },
      function scout_use_hello(r) {
        return r.decision?.content === "Use hello.txt"
      },
      function coder_edit(r) {
        return r.decision?.kind === "tool" && r.decision.name === "edit"
      },
      function coder_done(r) {
        return r.decision?.content === "DONE"
      },
      function reviewer_tester_pass(r) {
        return r.decision?.content === "PASS"
      },
    ],
    async verify({ project }, requests) {
      check(
        (await readFile(path.join(project, "hello.txt"), "utf8")) === "world\n",
        "unexpected original file",
      )
      check((await git(project, "status", "--porcelain")) === " M hello.txt\n", "expected one unstaged edit")
      check(
        (await git(project, "worktree", "list", "--porcelain")).match(/^worktree /gm)?.length === 1,
        "temporary worktree left behind",
      )
      const tools = (r) => r.body.tools?.map((t) => t.function.name) ?? []
      check(
        requests.find((r) => r.model === "worker")?.scrapes >= 6,
        "worker started before two healthy decode windows after prefill",
      )
      const lead = requests.find((r) => tools(r).includes("local_team"))
      check(
        requests.some((r) => r.decision.name === "team_wait"),
        "no lead supervision",
      )
      const cap = (r) => r.body.max_completion_tokens ?? r.body.max_tokens
      check(
        cap(lead) === 4096 && lead.body.reasoning_effort === "high",
        `lead options ${cap(lead)} ${lead.body.reasoning_effort}`,
      )
      check(
        lead && !tools(lead).some((t) => ["shell", "edit", "execute", "subagent"].includes(t)),
        "lead tools",
      )
      for (const role of ["SCOUT", "CODER", "REVIEWER", "TESTER"]) {
        const job = requests.find((r) =>
          r.body.messages.some((m) => JSON.stringify(m.content).includes("ROLE:" + role)),
        )
        check(job?.model === "worker", `missing ${role} on worker model`)
        check(
          cap(job) === (role === "SCOUT" ? 1234 : 4096) && job.body.reasoning_effort === "high",
          `${role} options ${cap(job)} ${job.body.reasoning_effort}`,
        )
        check(
          !tools(job).some((t) => ["shell", "execute", "subagent", "local_team"].includes(t)),
          `${role} tools`,
        )
        check(tools(job).includes("edit") === (role === "CODER"), `${role} edit permission`)
      }
    },
  })
}

async function testFailover(scenario) {
  const [lead, worker] = [createMockServer(), createMockServer()]
  let fixture
  try {
    await Promise.all([lead, worker].map((s) => new Promise((r) => s.once("listening", r))))
    lead.idle = worker.idle = true
    if (scenario === "offline lead") lead.healthy = () => false
    if (scenario === "offline worker") worker.healthy = () => false
    if (scenario === "both offline") {
      lead.healthy = () => false
      worker.healthy = () => worker.healthChecks >= 3
    }
    if (scenario === "lead retry") lead.reject = () => true
    if (scenario === "lost lead after review") lead.reject = (_, decision) => decision.content === "FINISHED"
    if (scenario === "interrupted writer") worker.reject = (_, decision) => decision.content === "DONE"
    fixture = await makeFixture({
      withPlugin: true,
      baseUrl: mockBaseUrl(lead),
      secondUrl: mockBaseUrl(worker),
    })
    const result = await runOpencode({
      ...fixture,
      fixedTitle: true,
      prompt: "/team --thinking low --max-tokens 2048 " + PROMPT,
      model: scenario === "offline lead" ? undefined : "mock/lead",
    })
    check(
      result.code === 0 &&
        result.stdout.includes("Applied reviewed, tested edits") &&
        result.stdout.includes("FINISHED"),
      `${scenario}: ${result.stdout.slice(-2000)} ${result.stderr.slice(-500)}`,
    )
    const all = [...lead.requests, ...worker.requests]
    for (const r of all)
      check(
        (r.body.max_tokens ?? r.body.max_completion_tokens) === 2048 && r.body.reasoning_effort === "low",
        `AI SDK options: ${r.model} ${r.body.max_tokens} ${r.body.max_completion_tokens} ${r.body.reasoning_effort}`,
      )
    check(all.filter((r) => r.decision.name === "edit").length === 1, "duplicate or missing edit")
    check(all.filter((r) => r.decision.content === "PASS").length === 2, "missing review")
    check(all.filter((r) => r.decision.name === "local_team").length === 1, "duplicate or missing plan")
    if (scenario === "offline worker")
      check(!worker.requests.length && lead.scrapes > 0, "expected serial lead")
    else if (scenario === "lost lead after review")
      check(
        lead.rejected === 1 && worker.requests.some((r) => r.decision.content === "FINISHED"),
        "missing fallback summary",
      )
    else if (scenario === "interrupted writer") {
      check(
        worker.rejected === 1 && lead.requests.some((r) => r.decision.content === "DONE"),
        "writer did not switch",
      )
      check(lead.scrapes > 0 && worker.scrapes > 0, "missing admission check")
    } else {
      check(!lead.requests.length && worker.scrapes > 0, "expected alternate lead")
      check(lead.rejected === Number(scenario === "lead retry"), "unexpected failed lead calls")
    }
    console.log(`PASS failover (${scenario})`)
  } finally {
    lead.close()
    worker.close()
    if (fixture && !KEEP) await rm(fixture.root, { recursive: true, force: true })
  }
}

async function main() {
  const version = await execFileP(OPENCODE_BIN, ["--version"]).catch((e) => ({
    stdout: `unknown (${e.message})`,
  }))
  console.log(`opencode: ${String(version.stdout).trim()} (expected v2.6.7)`)
  if (MODE === "mock-only") await testMockOnly()
  else if (MODE === "basic") await testBasic()
  else if (MODE === "plugin") await testPlugin()
  else {
    await testMockOnly()
    await testBasic()
    await testPlugin()
  }
  if (MODE === "plugin" || MODE === "all")
    for (const scenario of [
      "offline lead",
      "offline worker",
      "lead retry",
      "lost lead after review",
      "interrupted writer",
      "both offline",
    ])
      await testFailover(scenario)
  console.log("smoke: all requested scenarios passed")
}

main().catch((err) => {
  console.error(`FAIL: ${err.message}`)
  process.exit(1)
})

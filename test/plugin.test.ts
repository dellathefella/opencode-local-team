import assert from "node:assert/strict"
import test from "node:test"
import plugin from "../src/index.js"

// Exercise the hooks with the same metadata boundary that OpenCode uses between admission and dispatch.
async function host() {
  const hooks = new Map(),
    commands = new Map(),
    state = new Map(),
    profiles = new Map()
  const removed: string[] = []
  const notices: string[] = []
  let current: any
  const ctx = {
    location: { directory: process.cwd() },
    options: { lead: "local/main", worker: "other/small" },
    session: {
      hook: (k: string, fn: any) => hooks.set(k, fn),
      get: async () => ({ agent: "build", location: { directory: process.cwd() } }),
      switchModel: async () => {},
      synthetic: async ({ description }: any) => {
        notices.push(description)
      },
      prompt: async (input: any) => {
        current = input
      },
      create: async (input: any) => ({ id: "worker", ...input }),
      wait: async () => {},
      context: async () => [{ type: "assistant", error: { type: "model.unavailable" } }],
      remove: async ({ sessionID }: any) => {
        removed.push(sessionID)
      },
    },
    storage: { get: (k: string) => state.get(k), set: (k: string, v: any) => state.set(k, v) },
    command: { transform: (f: any) => f({ add: (cmd: any) => commands.set(cmd.name, cmd) }) },
    tool: {
      hook: (k: string, fn: any) => hooks.set(k, fn),
      transform: (f: any) => f({ add: (tool: any) => hooks.set(tool.name, tool.execute) }),
    },
    agent: {
      transform: (f: any) =>
        f({
          update: (name: string, fn: any) => {
            const profile = {}
            fn(profile)
            profiles.set(name, profile)
          },
        }),
    },
    permission: { hook: (name: string, f: any) => hooks.set(name, f), assert: async () => {} },
  }
  await plugin.setup(ctx as any)
  async function dispatch(text: string, command?: string, agent = "build", model = "main") {
    current = { text }
    if (command) await commands.get(command).execute({ sessionID: "s", prompt: { text } })
    const admitted = { sessionID: "s", messageID: "m", metadata: current.metadata, prompt: { text } }
    await hooks.get("prompt")(admitted)
    const event = {
      sessionID: "s",
      model: { providerID: "local", id: model },
      agent,
      system: [],
      options: {},
      messages: [{ role: "user", metadata: admitted.metadata, content: [{ type: "text", text }] }],
      tools: {
        read: {},
        local_team: {},
        team_wait: {},
        team_cancel: {},
        shell: {},
        edit: {},
        subagent: {},
        execute: {},
      },
    }
    await hooks.get("context")(event)
    return Object.keys(event.tools)
  }
  return { dispatch, hooks, profiles, state, removed, commands, ctx, notices, prompt: () => current }
}

test("help lists commands and status/stop operate while a worker is running", async () => {
  const { dispatch, commands, hooks, ctx, notices, prompt, state } = await host()
  const command = (name: string, text = "", sessionID = "s") =>
    commands.get(name).execute({ sessionID, prompt: { text } })
  await command("team-help")
  for (const key of commands.keys()) assert.ok(prompt().text.includes(`/${key}`))
  assert.match(prompt().text, /--max-tokens/)
  await dispatch("Review the entire codebase")
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const interrupted: string[] = []
  Object.assign(ctx.session, {
    wait: async (_: unknown, { signal }: any) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason))
        started()
      }),
    interrupt: async ({ sessionID }: any) => {
      interrupted.push(sessionID)
    },
  })
  const context = {
    sessionID: "s",
    agent: "build",
    signal: new AbortController().signal,
    progress: async () => {},
  }
  const run = hooks.get("local_team")({ tasks: [{ goal: "inspect", files: [] }] }, context)
  await ready
  await command("team-stop", "", "other")
  assert.deepEqual(interrupted, [])
  await command("team-status")
  assert.match(notices.at(-1)!, /w1 scout #1: Running other\/small/)
  assert.match((await run).content, /team_wait/)
  await assert.rejects(hooks.get("team_cancel")({ target: "all" }, { ...context, agent: "local-team-scout" }))
  await command("team-stop")
  assert.match((await hooks.get("team_wait")({}, context)).content, /Cancelled by user/)
  assert.deepEqual(interrupted, ["worker"])
  assert.equal(state.get("stats-s").agents[0].state, "Cancelled")
  assert.equal(state.get("stats-s").outcome, "cancelled")
})

test("automatic and explicit modes, step limits, plan protection and solo override", async () => {
  const { dispatch, profiles, state } = await host()
  assert.equal(profiles.get("local-team-coder").steps, 35)
  const feature = "Implement a new feature with tests"
  for (const mode of ["swarm", "team", undefined])
    assert.deepEqual(await dispatch(feature, mode), ["read", "local_team"])
  for (const plain of [
    await dispatch(feature, "solo"),
    await dispatch("What time is it?"),
    await dispatch(feature, undefined, "plan"),
    await dispatch(feature, undefined, "build", "different"),
  ]) {
    assert.ok(!plain.includes("local_team"))
    assert.ok(plain.includes("shell"))
  }
  state.set("done-m", true)
  assert.deepEqual(await dispatch(feature), ["read"])
})

test("test presets require confirmation; out-of-mode calls fail closed", async () => {
  const { dispatch, hooks } = await host()
  const decision = { action: "shell", metadata: { localTeamPreset: true }, effect: "allow" }
  hooks.get("evaluate")(decision)
  assert.equal(decision.effect, "ask")
  await dispatch("How do I do this?")
  await assert.rejects(hooks.get("local_team")({}, { agent: "build", sessionID: "s" }), /No active team/)
})

test("read-only requests reject writers, and execution guards cover tools outside the advertised list", async () => {
  const { dispatch, hooks } = await host()
  await dispatch("Review the entire codebase")
  const lead = { agent: "build", sessionID: "s" }
  await assert.rejects(
    hooks.get("local_team")({ tasks: [{ goal: "change", files: ["a"] }] }, lead),
    /Read-only/,
  )
  assert.throws(() => hooks.get("execute.before")({ ...lead, tool: "shell" }), /local_team/)
  assert.throws(
    () => hooks.get("execute.before")({ agent: "local-team-scout", tool: "edit" }),
    /worker scope/,
  )
  await dispatch("Implement a feature", "solo")
  hooks.get("execute.before")({ ...lead, tool: "shell" })
})

test("unavailable worker stops safely, removes the session and records a single failed run", async () => {
  const { dispatch, hooks, state, removed } = await host()
  await dispatch("Review the entire codebase")
  const plan = { tasks: [{ goal: "check", files: [] }] }
  const context = {
    sessionID: "s",
    agent: "build",
    signal: new AbortController().signal,
    progress: async () => {},
  }
  const invoke = () => hooks.get("local_team")(plan, context)
  const results = await Promise.allSettled([invoke(), invoke()])
  const errors = results.map((result) => (result.status === "rejected" ? result.reason.message : ""))
  assert.ok(errors.some((message) => message.includes("model.unavailable")))
  assert.ok(errors.some((message) => message.includes("duplicate")))
  assert.deepEqual(removed, ["worker"])
  assert.equal(state.get("stats-s").outcome, "blocked")
  await assert.rejects(invoke(), /already finished/)
})

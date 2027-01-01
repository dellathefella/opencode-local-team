# Smoke fixtures (no real inference)

Node >= 22.13, stdlib only. Loopback-only scripted OpenAI-compatible mock plus
an isolated `opencode run --standalone --format json` harness.

## Run

```sh
npm run smoke                       # build + run all scenarios
node smoke/run-smoke.mjs --mock-only
node smoke/run-smoke.mjs --basic    # no plugin: ordinary question -> "4"
node smoke/run-smoke.mjs --plugin   # full local_team flow (exit 2 if no dist)
SMOKE_KEEP=1 node smoke/run-smoke.mjs --plugin   # keep temp tree
```

Env: `OPENCODE_BIN` (default `opencode`), `SMOKE_TIMEOUT_MS` (default 120000).

## Isolation

Each scenario gets a fresh `mkdtemp` tree: its own `HOME`, `XDG_CONFIG_HOME`,
`XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, and a fresh git project
(`hello.txt` = `hello`, `check.js` passes only when it reads `world`).
The global `opencode.json` is written only under the temp `XDG_CONFIG_HOME`
and points the `mock` provider at `http://127.0.0.1:<port>/v1` with
`package: @opencode/ai/providers/openai-compatible`. No live config, no
shared service (`--standalone`). All inference uses the loopback mock. Temp trees are
deleted unless `--keep` / `SMOKE_KEEP=1`.

## Contract (mock-server.mjs)

Plugin options in the global config:

```json
{ "package": "<repo root, absolute>", "options": {
  "lead": "mock/lead", "worker": "mock/worker", "auto": true,
  "check": ["node", "check.js"],
  "pools": { "mock": { "url": "http://127.0.0.1:<port>/metrics", "slots": 8,
    "reserve": 1, "minTps": 15, "resumeTps": 20, "queueSeconds": 15 } } } }
```

| Situation | Mock reply |
|---|---|
| Lead, initial prompt `Implement a feature across multiple files: change hello.txt to world and update the test.` | `local_team` tool call: `{tasks:[{goal:"Change hello.txt to world", files:["hello.txt"]}]}` |
| Lead, after a tool result | `FINISHED` |
| Worker, `ROLE:SCOUT` in system/prompt | `Use hello.txt` |
| Worker, `ROLE:CODER`, no tool result yet | `edit` tool call: `hello.txt`, `hello` -> `world` |
| Worker, `ROLE:CODER`, after a tool result | `DONE` |
| Worker, `ROLE:REVIEWER` or `ROLE:TESTER` | `PASS` |
| Ordinary question `2 + 2` | `4` |

Both `stream: true` (SSE, `data: [DONE]`) and non-streaming responses are
handled.

## Assertions

The mock metrics endpoint simulates two slow requests, then simultaneous
prefill and decode, followed by recovery. The first team worker must wait
for two healthy, prefill-free decode windows. Direct chat and
`/solo` must leave the metrics endpoint untouched.

One run has the lead cancel while queued, before inference starts. Another
returns control to the supervising lead for `team_wait` and completes the
edit. Both provider adapters are checked for transmitted reasoning effort
and per-response token limits, including a lower scout cap.

The plugin scenarios verify ordinary chat and a literal `/solo` override, the
lead and worker tool lists, both independent review roles, the final unstaged
edit in the original checkout and removal of temporary worktrees. The CLI
needs a compiled `dist/index.js`; `npm run smoke` builds it first.

The failover scenarios use two loopback servers and the OpenAI-compatible AI SDK
provider. They simulate loss of either endpoint, lead failures before planning and after review, an
interrupted writer after its edit, and both endpoints going offline before one
recovers. Each run must apply a verified patch with one plan, one edit and two
passing reviews.

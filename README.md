# OpenCode Local Team

Use a strong local model as the lead and a second model for parallel coding work in [OpenCode V2](https://opencode.ai/docs/build/plugins/server). The lead breaks a request into assignments. The plugin runs the workers, checks their combined patch, and leaves successful edits **unstaged** for you to inspect.

Tested with OpenCode **2.6.7** on Linux, including a DeepSeek Lossless lead and Muse Glimmer workers on separate servers. The plugin uses OpenCode model IDs. It has no built-in endpoints, credentials, or telemetry service.

## Install from source

Use Node.js 22.13+, npm, Git, and OpenCode 2.6.7. Configure two tool-capable models in OpenCode and verify that each works independently.

```sh
git clone https://github.com/dellathefella/opencode-local-team.git
cd opencode-local-team
npm ci
npm run build
npm test
npm run smoke
```

Add the following entry to the existing `plugins` array in **global** `~/.config/opencode/opencode.json(c)`. Replace the path and both example model IDs. Keep the build outside the repositories you intend to work on. Temporary worktrees need access to the same global plugin and provider configuration.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-local-team",
      "options": {
        "lead": "local/deepseek",
        "worker": "local/muse",
        "auto": true,
        "teamSize": 4,
        "swarmSize": 8
      }
    }
  ]
}
```

OpenCode watches the configuration. Use `/reload` if needed. Select the lead model in a top-level **Build** session or an agent named `deepseek`. Run from a clean Git checkout with an initial commit. Try a read-only task first:

```text
/team Review the parser and test suite. Report the three most important missing cases.
```

The built plugin uses only Node built-ins at runtime. For a standalone installation, copy `package.json` and `dist/` into a separate directory and point `package` there. Remove the plugin entry to uninstall. To update, pull the source, run `npm ci`, rebuild, and refresh any standalone copy.

## Routing

| Request | Behavior |
| --- | --- |
| `/solo <task>` | Normal lead tools and existing OpenCode permissions. Skips the team controller. |
| `/team <task>` | Up to `teamSize` independent assignments. |
| `/swarm <task>` | Up to `swarmSize` assignments, useful for repository-wide analysis. |
| `/team-status` | Show the current phase, worker IDs, roles, queue reasons, timing and completed worker metrics. |
| `/team-stop` | Cancel the active run in this session, including queued jobs. |
| `/team-stop w3` | Cancel a worker by the ID shown in `/team-status`. |
| `/team-stats` | Summarize the latest completed run and its per-worker metrics. |
| `/team-help` | List commands, current limits and examples. |

The mode applies to one request. The registered task commands select the configured lead model, which remains selected. A literal `/team`, `/swarm` or `/solo` prefix in `opencode run` also works when the lead is already selected.

Automatic routing uses conservative English matching. For example, “Implement a feature across the parser and CLI” selects team mode, “Review the entire codebase” selects swarm, and “Fix this typo” stays direct. Plan, other models, and child sessions keep their normal workflow. Set `auto` to `false` to use only explicit commands.

To request the team explicitly, start the message with `/team` or `/swarm`. Asking for a model by name does not force team mode. Calls through OpenCode's built-in `subagent` tool run outside this plugin's queue and verification workflow.

The lead can inspect files and ask questions. In team mode, `local_team` is its only implementation tool. OpenCode still controls model turns: a lead can answer with text or ask for clarification without submitting a plan. A run starts when the lead calls the tool with a valid plan. Routing is a convenience, not an authorization boundary.

## Supervision and cancellation

After permission checks, the lead gets a progress update every `checkInSeconds` (default 60) during long runs. Workers continue in their worktrees while the lead decides whether to call `team_wait` or `team_cancel` with `target: "all"` or a worker ID. Only the owning lead session has those controls. Each check-in uses a model turn. If the lead stops responding and goes idle, the plugin cancels outstanding work. A reviewed patch waits until the lead resumes supervision before applying.

Use `/team-stop` for immediate cancellation or press **Esc** in the lead session. Stopping a scout skips its report. Stopping a writer, reviewer or tester blocks the entire patch without retry. Completed edits already applied to the checkout remain in place. While waiting for a permission decision, dismiss the pending approval as well.

An explicit stop or replacement such as “scratch that” in a steering message cancels the current run. Other steering messages prompt a check-in so the lead can decide whether to cancel. Queued follow-up prompts wait their turn. Identical research assignments share one scout. Two consecutive identical failure messages stop the run before rescue. A different second failure still allows rescue.

## Thinking and response limits

```text
/solo --thinking low --max-tokens 2048 Explain the parser.
/team --thinking high --max-tokens 8192 Add regression tests for the parser and CLI.
/swarm --thinking auto Review the entire repository.
```

Place flags before the task. `--thinking` accepts `auto`, `none`, `minimal`, `low`, `medium`, `high` or `xhigh`. Providers interpret effort differently. `auto` allows the lead to choose `thinking` and `maxTokens` per assignment for its scout and writer. A specific user effort takes precedence. Without an override, role defaults apply, then the selected model's settings. The smallest configured token cap wins. It limits each generation, including reasoning, across tool steps and failover attempts; it is not a total budget for the run. Very low limits can truncate tool calls.

Optional `generation` settings inside plugin options:

```json
{
  "generation": {
    "lead": { "maxTokens": 16384 },
    "scout": { "thinking": "low", "maxTokens": 4096 },
    "coder": { "thinking": "medium", "maxTokens": 16384 },
    "reviewer": { "thinking": "high", "maxTokens": 8192 },
    "tester": { "thinking": "medium", "maxTokens": 8192 },
    "rescue": { "thinking": "high", "maxTokens": 16384 }
  }
}
```

`/solo` keeps normal model settings unless flags are supplied. The plugin passes generation options to OpenCode; the endpoint must support them. Per-worker records contain model attempts, role, assignment number, requested overrides, wait and run time, reported input, output, reasoning and cache tokens, and first-token latency when available. Estimated tokens per second use timed assistant steps from first token to end of streaming. Incomplete or interrupted steps may have no usage data. These records exclude prompts, filenames and report text. OpenCode still records its own conversation history.

## Adaptive worker queue

To share capacity across sessions, add `pools` to plugin options. Each key is the provider ID before the first `/` in a model ID. Use the same metrics URL and limits for models on the same server. Providers without a pool retain the per-run limits. Example options for two local servers:

```json
{
  "lead": "main/reasoner",
  "worker": "fast/coder",
  "reader": "fast/reviewer",
  "pools": {
    "main": {
      "url": "http://127.0.0.1:8000/metrics",
      "slots": 4, "reserve": 1, "maxWorkers": 1,
      "minTps": 32, "resumeTps": 40
    },
    "fast": {
      "url": "http://127.0.0.1:8001/metrics",
      "slots": 64, "reserve": 4, "startWorkers": 3,
      "minTps": 15, "resumeTps": 20,
      "kvLimit": 0.95, "queueSeconds": 300
    }
  }
}
```

Set `slots` to the server's actual concurrency limit. `reserve` leaves headroom for other clients (default 0). `maxWorkers` caps simultaneous plugin sessions on that endpoint (default `slots - reserve`). Interactive leads and `/solo` bypass this queue. The lead pool applies to rescue workers. These limits cannot control other applications.

The plugin samples Prometheus metrics about every 1.5 seconds while workers are active or queued. It estimates **decode tokens per second per active request** from the change in generated tokens divided by elapsed seconds and the average decoding request count at the two samples. This is an average across the server, not an individual stream measurement. Choose `minTps` based on the slowest acceptable stream speed.

- On an idle server, start up to `startWorkers` (default 3, capped by `maxWorkers`). On a busy server wait for a speed measurement. Healthy windows increase the concurrency limit by up to two at a time.
- During prompt prefill, keep running workers active and hold new ones in the queue. The plugin ignores speed measurements that overlap prefill, including short prefills detected by a change in the uncached token counter between samples. After a clean interval, at most one new worker starts in the first eligible window. A genuine slowdown still requires two healthy windows. Continuous prefill can keep workers queued until `queueSeconds` expires.
- Below `minTps`, pause new jobs and let current ones finish. Resume after **two consecutive** windows at or above `resumeTps` (default `1.25 × minTps`). If the server drains completely, two idle samples allow one queued job to restart measurement. No synthetic inference is sent.
- A server backlog, occupied or reserved slots, or KV cache usage at `kvLimit` (default 0.95, when reported) also holds the queue. Missing or malformed metrics block admission. After `queueSeconds` (default 300) the assignment fails without retry or escalation. Worker execution timeouts begin after admission.
- Queue status appears in tool progress. `/team-stats` includes `queued` and `queueMs` (sum of wait times across assignments, which may exceed wall time).

Use a trusted, unauthenticated HTTP(S) endpoint exposing live counters. Supported formats include Limen, MLX-Serve and vLLM-style `vllm:num_requests_running`, `vllm:num_requests_waiting` and `vllm:generation_tokens_total`. Servers that publish token counts only at completion can appear stalled. Counter resets and stale samples require fresh measurements.

Prefill detection is automatic. Limen supplies `limen_requests_prefilling`, `limen_requests_decoding`, `limen_prefill_tokens_remaining` and `limen_prefill_tokens_total`. MLX-Serve supplies `mlx_serve:requests_prefilling`, `mlx_serve:prefill_tokens_expected`, `mlx_serve:prefill_tokens_live` and `mlx_serve:prefill_tokens_total`. The plugin prefers native Limen gauges when compatibility aliases are present. Servers without these signals use the regular throughput and capacity checks.

Separate CLI processes that share `$XDG_STATE_HOME` (default `~/.local/state`) coordinate through `opencode-local-team/capacity.sqlite`. The local queue stores endpoint hashes, counters and temporary tickets. Oldest waiting tickets start first. Crashed sessions' leases expire after 30 seconds. Different hosts see server load through metrics but have separate queues.

## Local failover

Add `"failover": true` alongside `pools` in the example above to let either local provider handle the other's work. Enable this only if **both providers are trusted with the full conversation, repository content and tool results**, including `/solo` requests. Configure distinct metrics origins, `maxWorkers: 1` on the lead pool, and a reader on the worker provider. Both servers must return HTTP success and JSON `{"status":"ok"}` from `/health` on their metrics origin. Health checks use a two-second timeout and send no credentials.

| Availability | Behavior |
| --- | --- |
| Both online | Use the selected lead and normal worker routing. |
| Worker offline | The lead model handles assignments one at a time. Separate review sessions, test commands and permission checks still apply. |
| Lead offline | The worker model takes over the same top-level Build or DeepSeek chat. `/solo` stays direct. The plugin checks for lead recovery on the next prompt. |
| Both offline | Hold pending assignments and live worktrees while checking for recovery. Stop the run to cancel and clean up. |

Assignments acquire capacity on the server that will actually run them. Prefill, low throughput, server backlog and missing metrics alone never trigger failover. A connection error, provider timeout or HTTP 502/503/504 puts the affected provider on a five-second cooldown. OpenCode handles lead retries within its own attempt limit. An interrupted worker starts a fresh session with the same role, permissions and worktree, so it can inspect partial edits. Four inference failures in one assignment block the run. The `failovers` counter in `/team-stats` counts worker starts on the alternate provider.

Recovery requires a running OpenCode process. There is no disk checkpoint for resuming a cancelled run or a process crash. Large conversations may exceed the alternate model's context window. Other agents, manually selected unrelated models and auxiliary requests such as title generation keep their own routing.

## What happens during a run

1. Validate exclusive, repository-relative file lists. An empty list requests research only. Check the lead's `subagent`, `edit`, and `shell` permissions as applicable.
2. Run one read-only scout per assignment. Research-only runs return their reports here.
3. Give each writer a detached Git worktree at the original commit. Writers have read tools and edit permission for their assigned files. The controller rejects unexpected changes.
4. Combine the patches in another disposable worktree. Separate reviewer and tester sessions must each return `PASS` on their first line. The tester assesses coverage; the controller executes the test command.
5. On an implementation, review, or test failure, retry the writing round once with feedback. On the last attempt, run writers sequentially on the lead model. Each candidate goes through both reviews and testing. Missing permissions, unavailable scouts, and changed original checkouts block the run.
6. Verify the reviewed patch is unchanged, recheck the original HEAD and clean status, then run `git apply --check` and `git apply`. Inspect with `git diff` and `git status`. New files are untracked. The plugin never commits or pushes.

Worker sessions are temporary. OpenCode 2.6.7 gives children their parent's directory, so worktree jobs use separate sessions with explicit locations and permission rules. Each session's directory is checked before prompting. Stop the tool in OpenCode to request cancellation. The controller drains work and cleans up before returning; an apply already in progress can finish. After a server crash, inspect `git worktree list` for abandoned worktrees.

## Verification and limits

**Use trusted repositories and checks.** Worktrees isolate edits, but Git hooks and test commands can execute project code with your account's filesystem, network, and environment access. Tests run against model-generated changes. Review approval requests carefully, especially with auto-approval enabled. Worker prompts, diffs, and error excerpts go to the providers you configure.

Without a fixed `check`, the lead must select an approval-gated preset for edits: `node` (`node --test`), `npm` (`npm test`), `python` (`python3 -m pytest -q`), `go` (`go test ./...`) or `rust` (`cargo test`). To use a trusted custom command, add e.g. `"check": ["node", "scripts/verify.mjs"]` to plugin options. It runs directly as an argument array in the combined worktree and follows your shell permissions. A global fixed check applies to **every** project. Dependencies in ignored directories such as `node_modules` are absent from fresh worktrees. Choose a check that works from a fresh checkout.

| Option | Default | Meaning |
| --- | --- | --- |
| `lead`, `worker` | required | OpenCode `provider/model` IDs, optionally `#variant` |
| `reader` | `worker` | Model for scouting, review, and coverage assessment |
| `auto` | `true` | Enable automatic classification |
| `teamSize` | `4` | 1–6 assignments per team run |
| `swarmSize` | `8` | `teamSize`–16 assignments per swarm |
| `timeoutSeconds` | `600` | 10–3600 seconds per worker or check |
| `reportChars` | `1600` | 250–6000 characters per worker report |
| `check` | unset | Fixed verification command as an argument array |
| `pools` | unset | Provider IDs mapped to adaptive queue settings |
| `failover` | `false` | Allow the two configured providers to cover outages |
| `checkInSeconds` | `60` | Seconds between lead decisions during long runs (1–3600) |
| `generation` | unset | Optional per-role `thinking` and `maxTokens` settings |

Worker step limits: scout 12, coder 35, reviewer 15, tester 20, lead-model rescue 40. The primary agent retains its own step limit. Assignment limits apply per run, with one active team per checkout in a plugin runtime. The capacity queue coordinates inference; checkout locks remain local to each runtime. Avoid editing the original checkout during a run.

Use small text changes: at most 12 files per assignment and 48,000 bytes per combined diff. Binary files, symlink targets, renames, special paths, and dirty checkouts are unsupported for team edits. Use `/solo` for these cases. Plugin storage retains a completion marker per attempted run and the latest session counters (outcome, time, tasks, calls, retries, escalations, reviews, checks). OpenCode has its own session history.

## Development

`npm run check` type-checks the plugin. `npm test` exercises routing, permissions, worktrees, retries, cancellation, and application with temporary Git repositories. `npm run smoke` builds and runs the installed OpenCode CLI against a [loopback mock provider](smoke/README.md), including solo and a complete team edit. No model downloads are needed.

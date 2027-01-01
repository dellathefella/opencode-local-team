import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { classify, options, pass, readOnly, validatePlan, workerRules } from "../src/policy.js"
import { newStats, runTeam, type Run } from "../src/workflow.js"
import { QueueTimeout } from "../src/queue.js"

const settings = options({ lead: "local/org/name#large", worker: "quick/worker" })
test("routing and boundaries", () => {
  assert.equal(classify("Implement a feature across the API and frontend"), "team")
  assert.equal(classify("Review the entire codebase"), "swarm")
  assert.equal(classify("Explain how I can add a feature"), "solo")
  assert.equal(classify("Fix this typo"), "solo")
  assert.equal(classify("Build a feature without delegation"), "solo")
  const request = "Implement a feature across two files. Do not change tests."
  assert.equal(classify(request), "team")
  assert.equal(readOnly(request), false)
  assert.ok(readOnly("Describe the changes. Do not change any files."))
  assert.deepEqual(settings.lead, { providerID: "local", id: "org/name", variant: "large" })
  assert.throws(() => options({ lead: "a/b", worker: "c/d", teamSize: 7 }))
  assert.throws(() => options({ lead: "a/b", worker: "c/d", check: "npm test" }))
  assert.ok(pass("PASS\nchecked"))
  for (const report of ["FAIL", "pass", "PASS?", "PASS with concerns", ""]) assert.ok(!pass(report))
  for (const name of [
    "*",
    "/a",
    "../b",
    "x/../../a",
    "a/.git/HEAD",
    "x/.env",
    "x/.opencode/config",
    "./x",
    "a\\b",
  ])
    assert.throws(() => validatePlan([{ goal: "write", files: [name] }], 1))
  const plan = [
    { goal: "one", files: ["a"] },
    { goal: "two", files: ["A"] },
  ]
  assert.throws(() => validatePlan(plan, 2), /ownership/)
  assert.throws(() => validatePlan(plan, 1), /independent/)
  assert.deepEqual(
    workerRules(["a"]).filter((x) => x.action === "edit"),
    [{ action: "edit", resource: "a", effect: "allow" }],
  )
})

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "team-test-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
  git("init", "-q")
  await writeFile(join(root, "a"), "old\n")
  git("add", "a")
  git("-c", "user.name=Example", "-c", "user.email=test@example.invalid", "commit", "-qm", "sample")
  const controller = new AbortController()
  const run: Run = {
    root,
    settings,
    tasks: [
      { goal: "change", files: ["a"] },
      { goal: "add", files: ["b"] },
    ],
    signal: controller.signal,
    progress: async () => {},
    authorize: async () => {},
    async worker({ role, files, directory }) {
      if (role === "coder" || role === "rescue") await writeFile(join(directory, files[0]), "new\n")
      return "PASS"
    },
    async check(directory) {
      for (const f of ["a", "b"]) assert.equal(await readFile(join(directory, f), "utf8"), "new\n")
      assert.equal(git("status", "--porcelain"), "")
    },
  }
  t.after(async () => {
    try {
      assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  return { run, controller, git }
}

test("workers in distinct worktrees, combined gate and unstaged application", async (t) => {
  const { run, git } = await fixture(t)
  const original = run.worker
  const dirs = new Set()
  run.worker = async (job) => {
    if (job.role === "coder") dirs.add(job.directory)
    return original(job)
  }
  const stats = newStats()
  await runTeam(run, stats)
  assert.equal(dirs.size, 2)
  assert.equal(stats.outcome, "applied")
  assert.equal(stats.checks, 1)
  assert.equal(stats.reviews, 1)
  assert.equal(git("status", "--porcelain"), " M a\n?? b\n")
})

test("reject review then fail verification, escalate and re-review", async (t) => {
  const { run } = await fixture(t)
  const original = run.worker
  let reviews = 0,
    checks = 0,
    rescue = 0
  run.worker = async (job) => {
    if (job.role === "reviewer" && ++reviews === 1) return "FAIL\nwrong result"
    if (job.role === "rescue") {
      rescue++
      assert.match(job.prompt, /failed check/)
    }
    return original(job)
  }
  run.check = async () => {
    if (++checks === 1) throw new Error("failed check")
  }
  const stats = newStats()
  await runTeam(run, stats)
  assert.deepEqual([reviews, checks, rescue, stats.retries, stats.escalations], [3, 2, 2, 1, 1])
})

test("permission failures, missing tests and repeated refusal cannot apply", async (t) => {
  const { run, git } = await fixture(t)
  await assert.rejects(runTeam({ ...run, check: undefined }, newStats()), /No test/)
  await assert.rejects(
    runTeam(
      {
        ...run,
        authorize: async () => {
          throw Error("denied")
        },
      },
      newStats(),
    ),
    /denied/,
  )
  const original = run.worker
  run.worker = (job) => (job.role === "tester" ? Promise.resolve("uncertain") : original(job))
  const stats = newStats()
  await assert.rejects(runTeam(run, stats), /Review blocked/)
  assert.equal(stats.checks, 0)
  assert.equal(git("status", "--porcelain"), "")
})

test("abort drains workers, prevents apply and releases the repo lock", async (t) => {
  const { run, git, controller } = await fixture(t)
  run.check = async () => {
    await assert.rejects(runTeam(run, newStats()), /already has an active team/)
    controller.abort()
  }
  const stats = newStats()
  await assert.rejects(runTeam(run, stats), /abort/i)
  assert.equal(stats.outcome, "cancelled")
  assert.equal(git("status", "--porcelain"), "")
  const readOnly = { ...run, tasks: [{ goal: "read", files: [] }], signal: new AbortController().signal }
  assert.equal(await runTeam(readOnly, newStats()), "PASS")
})

test("test-generated edits invalidate the reviewed patch", async (t) => {
  const { run, git } = await fixture(t)
  run.check = async (directory) => {
    await writeFile(join(directory, "a"), "different\n")
  }
  await assert.rejects(runTeam(run, newStats()), /Tests changed/)
  assert.equal(git("status", "--porcelain"), "")
})

test("a queue timeout never shifts work to the rescue model", async (t) => {
  const { run, git } = await fixture(t)
  const original = run.worker
  run.worker = async (job) => {
    if (job.role === "coder") throw new QueueTimeout("Worker queue timed out")
    return original(job)
  }
  const stats = newStats()
  await assert.rejects(runTeam(run, stats), QueueTimeout)
  assert.equal(stats.retries + stats.escalations, 0)
  assert.equal(git("status", "--porcelain"), "")
})

test("duplicate research runs once and repeated identical failures stop before rescue", async (t) => {
  const { run, controller, git } = await fixture(t)
  const stats = newStats()
  await runTeam({ ...run, tasks: Array(2).fill({ goal: "inspect", files: [] }) }, stats)
  assert.equal(stats.duplicates, 1)
  assert.equal(stats.calls, 1)
  const failed = newStats()
  run.stop = () => controller.abort()
  run.check = async () => {
    throw Error("identical failure")
  }
  await assert.rejects(runTeam(run, failed), /identical failure/)
  assert.equal(failed.checks, 2)
  assert.equal(failed.escalations, 0)
  assert.equal(failed.outcome, "cancelled")
  assert.equal(git("status", "--porcelain"), "")
})

test("changes to the original during verification survive and block application", async (t) => {
  const { run } = await fixture(t)
  run.check = async () => {
    await writeFile(join(run.root, "a"), "user changed\n")
  }
  await assert.rejects(runTeam(run, newStats()), /not clean/)
  assert.equal(await readFile(join(run.root, "a"), "utf8"), "user changed\n")
})

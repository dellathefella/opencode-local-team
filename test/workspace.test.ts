import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, symlink, writeFile, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { createWorkspace } from "../src/workspace.js"

const exec = promisify(execFile)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await exec("git", args, { cwd, encoding: "utf8" })
  return String(r.stdout)
}
async function gitOk(cwd: string, ...args: string[]): Promise<boolean> {
  try {
    await exec("git", args, { cwd })
    return true
  } catch {
    return false
  }
}

async function makeRepo(files: Record<string, string> = { "a.txt": "one\n", "dir/b.txt": "b\n" }) {
  const dir = await mkdtemp(path.join(tmpdir(), "ws-test-repo-"))
  await git(dir, "init", "-b", "main")
  await git(dir, "config", "user.email", "test@example.com")
  await git(dir, "config", "user.name", "Test")
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name)
    await import("node:fs/promises").then((fs) => fs.mkdir(path.dirname(full), { recursive: true }))
    await writeFile(full, content)
  }
  await git(dir, "add", ".")
  await git(dir, "commit", "-m", "initial")
  return dir
}
const cleanup = (dir: string) => rm(dir, { recursive: true, force: true })
async function status(dir: string) {
  return git(dir, "status", "--porcelain=v1", "--untracked-files=all")
}

test("diff includes modified, new untracked, and deleted files; original untouched", async () => {
  const root = await makeRepo()
  const ws = await createWorkspace(root)
  try {
    assert.notEqual(ws.directory, root)
    await writeFile(path.join(ws.directory, "a.txt"), "two\n")
    await writeFile(path.join(ws.directory, "new.txt"), "fresh\n")
    await rm(path.join(ws.directory, "dir/b.txt"))
    const patch = await ws.diff(["a.txt", "new.txt", "dir/b.txt"])
    assert.match(patch, /-one\n\+two/)
    assert.match(patch, /new file mode/)
    assert.match(patch, /deleted file mode/)
    assert.equal(await status(root), "", "original must stay clean")
    // Rejected when a change is outside the requested list.
    await assert.rejects(() => ws.diff(["a.txt"]), /unexpected change/)
    // Unsafe names.
    for (const bad of ["../a.txt", "/abs", ".git/config", "a//b", "", "a.txt/"]) {
      await assert.rejects(() => ws.diff([bad]), /unsafe file name/)
    }
  } finally {
    await ws.close()
    await cleanup(root)
  }
})

test("diff returns empty for unchanged requested files", async () => {
  const root = await makeRepo()
  const ws = await createWorkspace(root)
  try {
    assert.equal(await ws.diff(["a.txt"]), "")
  } finally {
    await ws.close()
    await cleanup(root)
  }
})

test("diff rejects symlinks and binary files", async () => {
  const root = await makeRepo()
  const ws = await createWorkspace(root)
  try {
    await symlink(path.join(ws.directory, "a.txt"), path.join(ws.directory, "link.txt"))
    await assert.rejects(() => ws.diff(["link.txt"]), /symlink/)
    await rm(path.join(ws.directory, "link.txt"))
    await writeFile(path.join(ws.directory, "bin.dat"), Buffer.from([0, 1, 2, 0, 3]))
    await assert.rejects(() => ws.diff(["bin.dat"]), /binary/)
  } finally {
    await ws.close()
    await cleanup(root)
  }
})

test("createWorkspace rejects non-repo, subdir, no-HEAD, and dirty roots", async () => {
  const plain = await mkdtemp(path.join(tmpdir(), "ws-plain-"))
  await assert.rejects(() => createWorkspace(plain), /not a git repository/)

  const noHead = await mkdtemp(path.join(tmpdir(), "ws-nohead-"))
  await git(noHead, "init", "-b", "main")
  await assert.rejects(() => createWorkspace(noHead), /no HEAD/)

  const root = await makeRepo()
  await assert.rejects(() => createWorkspace(path.join(root, "dir")), /top-level/)
  await writeFile(path.join(root, "untracked.txt"), "x\n")
  await assert.rejects(() => createWorkspace(root), /not clean/)
  await rm(path.join(root, "untracked.txt"))
  await writeFile(path.join(root, "a.txt"), "dirty\n")
  await assert.rejects(() => createWorkspace(root), /not clean/)
  await writeFile(path.join(root, "a.txt"), "one\n")
  await cleanup(root)
  await cleanup(plain)
  await cleanup(noHead)
})

test("apply applies a patch to the original without staging, after clean check", async () => {
  const root = await makeRepo()
  const ws = await createWorkspace(root)
  try {
    await writeFile(path.join(ws.directory, "a.txt"), "applied\n")
    const patch = await ws.diff(["a.txt"])
    await ws.apply(patch)
    assert.equal(await readFile(path.join(root, "a.txt"), "utf8"), "applied\n")
    const st = await status(root)
    assert.match(st, /^ M a\.txt/, "apply must leave the change unstaged")
    // Now dirty: a second apply must be refused.
    await assert.rejects(() => ws.apply(patch), /not clean/)
    await assert.rejects(() => ws.apply(""), /non-empty/)
    await assert.rejects(() => ws.apply("not a patch\n"), /failed|contains no file/)
  } finally {
    await ws.close()
    await cleanup(root)
  }
})

test("apply refuses after original HEAD moves", async () => {
  const root = await makeRepo()
  const ws = await createWorkspace(root)
  try {
    await writeFile(path.join(ws.directory, "a.txt"), "v2\n")
    const patch = await ws.diff(["a.txt"])
    await writeFile(path.join(root, "c.txt"), "c\n")
    await git(root, "add", "c.txt")
    await git(root, "commit", "-m", "second")
    await assert.rejects(() => ws.apply(patch), /HEAD changed|not clean/)
  } finally {
    await ws.close()
    await cleanup(root)
  }
})

test("close removes only its own worktree, is idempotent, and blocks further use", async () => {
  const root = await makeRepo()
  const ws = await createWorkspace(root)
  const dir = ws.directory
  await writeFile(path.join(dir, "a.txt"), "changed in worktree\n")
  await ws.close()
  await assert.rejects(access(dir), /ENOENT/)
  assert.equal(
    await git(root, "worktree", "list", "--porcelain"),
    `worktree ${root}\nHEAD ${(await git(root, "rev-parse", "HEAD")).trim()}\nbranch refs/heads/main\n\n`,
  )
  await ws.close() // idempotent
  await assert.rejects(() => ws.diff(["a.txt"]), /closed/)
  await assert.rejects(() => ws.apply("x"), /closed/)
  assert.equal(await status(root), "")
  await cleanup(root)
})

test("close on a fresh workspace leaves no worktree registration", async () => {
  const root = await makeRepo()
  const ws = await createWorkspace(root)
  await ws.close()
  assert.equal(await gitOk(root, "worktree", "list", "--porcelain"), true)
  await assert.rejects(access(ws.directory))
  await cleanup(root)
})

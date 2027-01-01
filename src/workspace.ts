import { spawn } from "node:child_process"
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
const MAX_PATCH_BYTES = 1_048_576 // 1 MiB

export interface Workspace {
  directory: string
  diff(files: string[]): Promise<string>
  apply(patch: string): Promise<void>
  close(): Promise<void>
}

interface RunResult {
  stdout: string
  stderr: string
}

async function runGit(
  args: string[],
  options: { input?: string; readOnly?: boolean } = {},
): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn("git", args, {
      windowsHide: true,
      env: options.readOnly ? { ...process.env, GIT_OPTIONAL_LOCKS: "0" } : process.env,
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000)
    const onData = (chunks: Buffer[]) => (chunk: Buffer) => {
      chunks.push(chunk)
      size += chunk.length
      if (size > 16 * 1024 * 1024) child.kill("SIGKILL")
    }
    child.stdout.on("data", onData(out))
    child.stderr.on("data", onData(err))
    child.on("error", (e) => {
      clearTimeout(timer)
      reject(new Error(`git ${args[0]} failed: ${e.message}`))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString("utf8")
      const stderr = Buffer.concat(err).toString("utf8")
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(`git ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`))
    })
    if (child.stdin) {
      child.stdin.on("error", () => undefined)
      if (options.input !== undefined) child.stdin.write(options.input)
      child.stdin.end()
    }
  })
}

function validateFileName(file: unknown): asserts file is string {
  if (typeof file !== "string") throw new Error("diff files must be strings")
  if (file.length === 0) throw new Error('unsafe file name: ""')
  if (
    file.includes("\0") ||
    file.includes("\\") ||
    file.startsWith("/") ||
    /^[A-Za-z]:/.test(file) ||
    file.startsWith("-") ||
    file.startsWith(":(")
  ) {
    throw new Error(`unsafe file name: ${JSON.stringify(file)}`)
  }
  const segments = file.split("/")
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment === ".git" ||
      segment.startsWith("-") ||
      /[*?[\]:]/.test(segment)
    ) {
      throw new Error(`unsafe file name: ${JSON.stringify(file)}`)
    }
  }
}

function parsePorcelainZ(stdout: string): { code: string; path: string }[] {
  const entries: { code: string; path: string }[] = []
  const parts = stdout.split("\0")
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part) continue
    if (part.length < 4 || part[2] !== " ") {
      throw new Error("unexpected git status output")
    }
    const code = part.slice(0, 2)
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      throw new Error("renames/copies are not supported in diff")
    }
    entries.push({ code, path: part.slice(3) })
  }
  return entries
}

async function assertCleanTopLevel(root: string): Promise<string> {
  let top: string
  try {
    top = (await runGit(["-C", root, "rev-parse", "--show-toplevel"], { readOnly: true })).stdout.trim()
  } catch {
    throw new Error(`not a git repository: ${root}`)
  }
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(root)
  } catch {
    throw new Error(`root does not exist: ${root}`)
  }
  let canonicalTop: string
  try {
    canonicalTop = await realpath(top)
  } catch {
    canonicalTop = top
  }
  if (canonicalTop !== canonicalRoot) {
    throw new Error("root must be the git top-level checkout")
  }
  let head: string
  try {
    head = (
      await runGit(["-C", root, "rev-parse", "--verify", "HEAD^{commit}"], { readOnly: true })
    ).stdout.trim()
  } catch {
    throw new Error("repository has no HEAD commit")
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new Error("invalid HEAD")
  const status = (
    await runGit(["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { readOnly: true })
  ).stdout
  if (status.length > 0) throw new Error("repository is not clean (including untracked files)")
  return head
}

export async function assertNoSymlinkComponents(directory: string, file: string): Promise<void> {
  validateFileName(file)
  const parts = file.split("/")
  let current = directory
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i])
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return // new or deleted file, possibly in a new directory
      }
      throw error
    }
    if (info.isSymbolicLink()) throw new Error(`symlink not allowed: ${file}`)
    if (i === parts.length - 1 && !info.isFile()) {
      throw new Error(`not a regular file: ${file}`)
    }
  }
}

function parsePatchPaths(patch: string): string[] {
  const paths: string[] = []
  for (const line of patch.split("\n")) {
    let m = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
    if (m) {
      paths.push(m[1], m[2])
      continue
    }
    m = /^(?:---|\+\+\+) (?!\/dev\/null)(?:[ab]\/)?(.+?)(?:\t.*)?$/.exec(line)
    if (m) paths.push(m[1])
  }
  return paths
}

export async function applyReviewed(root: string, head: string, patch: string, signal?: AbortSignal) {
  if (typeof patch !== "string" || !patch.trim()) throw new Error("patch must be a non-empty string")
  if (
    patch.includes("\0") ||
    Buffer.byteLength(patch) > MAX_PATCH_BYTES ||
    /^Binary files .* differ$|^GIT binary patch$/m.test(patch)
  )
    throw new Error("binary or oversized patch")
  const paths = parsePatchPaths(patch)
  if (!paths.length) throw new Error("patch contains no file changes")
  for (const p of paths) validateFileName(p)
  if ((await assertCleanTopLevel(root)) !== head)
    throw new Error("original HEAD changed since workspace creation")
  await runGit(["-C", root, "apply", "--check"], { input: patch })
  signal?.throwIfAborted()
  await runGit(["-C", root, "apply"], { input: patch })
}

export async function createWorkspace(root: string): Promise<Workspace> {
  if (typeof root !== "string" || root.length === 0) {
    throw new Error("root must be a non-empty path")
  }
  const resolvedRoot = path.resolve(root)
  const head = await assertCleanTopLevel(resolvedRoot)

  const parent = await mkdtemp(path.join(await realpath(tmpdir()), "opencode-workspace-"))
  const directory = path.join(parent, "worktree")
  try {
    await runGit(["-C", resolvedRoot, "worktree", "add", "--detach", directory, head])
  } catch (error) {
    await rm(parent, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }

  let closed = false
  const assertOpen = () => {
    if (closed) throw new Error("workspace is closed")
  }

  return {
    directory,

    async diff(files: string[]): Promise<string> {
      assertOpen()
      if (!Array.isArray(files) || files.length === 0) {
        throw new Error("diff requires a non-empty array of files")
      }
      for (const file of files) validateFileName(file)
      if (new Set(files).size !== files.length) throw new Error("duplicate files in diff")

      const status = (
        await runGit(["-C", directory, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
          readOnly: true,
        })
      ).stdout
      const changed = parsePorcelainZ(status)
      const requested = new Set(files)
      for (const entry of changed) {
        validateFileName(entry.path)
        if (![" ", "?"].includes(entry.code[0])) throw new Error("unexpected staged change")
        if (!requested.has(entry.path)) {
          throw new Error(`unexpected change outside diff list: ${entry.path}`)
        }
      }
      const selected = files.filter((f) => changed.some((e) => e.path === f))
      if (selected.length === 0) return ""

      for (const file of selected) await assertNoSymlinkComponents(directory, file)

      // Intent-to-add makes untracked files visible to `git diff`.
      // This mutates only the disposable worktree index, never the original.
      const untracked = changed.filter((e) => e.code === "??").map((e) => e.path)
      if (untracked.length > 0) {
        await runGit(["-C", directory, "add", "-N", "--", ...untracked])
      }

      const numstat = (
        await runGit(["-C", directory, "diff", "--numstat", "-z", "--", ...selected], { readOnly: true })
      ).stdout
      const fields = numstat.split("\0").filter(Boolean)
      // With -z, each record is "adds\tdeletes\t" followed by the path.
      for (let i = 0; i < fields.length; i++) {
        if (fields[i].includes("\t-") || fields[i].startsWith("-\t")) {
          throw new Error(`binary file not allowed in diff: ${fields[i].split("\t").at(-1)}`)
        }
      }

      const patch = (
        await runGit(
          [
            "-C",
            directory,
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--",
            ...selected,
          ],
          { readOnly: true },
        )
      ).stdout
      if (Buffer.byteLength(patch, "utf8") > MAX_PATCH_BYTES) {
        throw new Error(`patch exceeds ${MAX_PATCH_BYTES} bytes`)
      }
      if (/^Binary files .* differ$/m.test(patch) || patch.includes("GIT binary patch")) {
        throw new Error("binary patches are not allowed")
      }
      return patch
    },

    async apply(patch: string): Promise<void> {
      assertOpen()
      await applyReviewed(resolvedRoot, head, patch)
    },

    async close(): Promise<void> {
      if (closed) return
      // Mark closed first so diff/apply fail even if removal errors.
      closed = true
      const listed = (
        await runGit(["-C", resolvedRoot, "worktree", "list", "--porcelain"], { readOnly: true })
      ).stdout
        .split("\n")
        .some((line) => line === `worktree ${directory}`)
      if (!listed) {
        // Not registered as a worktree for this root: do not delete anything.
        throw new Error("refusing to remove a directory that is not this workspace's worktree")
      }
      let canonicalDir = directory
      try {
        canonicalDir = await realpath(directory)
      } catch {
        /* may be gone */
      }
      if (canonicalDir === (await realpath(resolvedRoot).catch(() => resolvedRoot))) {
        throw new Error("refusing to remove the original repository")
      }
      await runGit(["-C", resolvedRoot, "worktree", "remove", "--force", directory])
      await rm(parent, { recursive: true, force: true })
    },
  }
}

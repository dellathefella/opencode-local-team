import { parsePools } from "./pressure.js"
import { generation, limits, type Generation } from "./generation.js"

export type Mode = "solo" | "team" | "swarm"
export type Task = { goal: string; files: string[] } & Generation
export type Model = { providerID: string; id: string; variant?: string }
export const roles = { scout: 12, coder: 35, tester: 20, reviewer: 15, rescue: 40 }
export type Role = keyof typeof roles

function model(value: unknown): Model {
  if (typeof value !== "string") throw new Error("Configure lead and worker as provider/model")
  const match = /^([^/\s#]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(value)
  if (!match) throw new Error("Expected provider/model or provider/model#variant")
  return { providerID: match[1], id: match[2], ...(match[3] && { variant: match[3] }) }
}

export function options(input: Record<string, unknown>) {
  if (input.auto !== undefined && typeof input.auto !== "boolean") throw new Error("auto must be a boolean")
  const number = (key: string, fallback: number, min: number, max: number) => {
    const n = input[key] ?? fallback
    if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max)
      throw new Error(`${key} must be an integer between ${min} and ${max}`)
    return n
  }
  const check = input.check
  if (
    check !== undefined &&
    (!Array.isArray(check) ||
      !check.length ||
      check.some((x) => typeof x !== "string" || !x || /[\0\r\n]/.test(x)))
  )
    throw new Error('check must be an argv array, e.g. ["node", "--test"]')
  const team = number("teamSize", 4, 1, 6)
  const settings = {
    generation: limits(input.generation),
    checkIn: number("checkInSeconds", 60, 1, 3600) * 1000,
    failover: input.failover === true,
    pools: parsePools(input.pools),
    lead: model(input.lead),
    worker: model(input.worker),
    reader: model(input.reader ?? input.worker),
    auto: input.auto !== false,
    team,
    swarm: number("swarmSize", 8, team, 16),
    timeout: number("timeoutSeconds", 600, 10, 3600) * 1000,
    report: number("reportChars", 1600, 250, 6000),
    check: check as string[] | undefined,
  }
  if (input.failover !== undefined && typeof input.failover !== "boolean")
    throw new Error("failover must be a boolean")
  if (settings.failover) {
    const lead = settings.pools.get(settings.lead.providerID)
    const worker = settings.pools.get(settings.worker.providerID)
    if (
      !lead ||
      !worker ||
      new URL(lead.url).origin === new URL(worker.url).origin ||
      settings.reader.providerID !== settings.worker.providerID ||
      lead.maxWorkers !== 1
    )
      throw new Error(
        "Failover requires separate lead and worker pools, lead maxWorkers: 1 and a reader on the worker provider",
      )
  }
  return settings
}
export type Settings = ReturnType<typeof options>

// Err toward normal interaction for questions, small fixes and operator requests.
export function classify(text: string): Mode {
  const task = text.trim()
  if (
    !/^(?:(?:please|can you|could you|let's)\s+)*(?:implement|create|build|refactor|migrate|add|fix|update|rewrite|replace|port|rename|audit|review)\b/i.test(
      task,
    ) ||
    /\b(?:do not|don't|without|no)\s+(?:(?:use|using|spawn|spawning)\s+)?(?:delegat|subagent|agent|swarm)/i.test(
      task,
    )
  )
    return "solo"
  if (/\b(repo(?:sitory)?[- ]wide|entire (?:repository|codebase)|all packages|monorepo)\b/i.test(task))
    return "swarm"
  return /\b(across|multi[- ]?(?:file|module)|multiple files|end[- ]to[- ]end|feature|and (?:add|write|update|fix|test|verify)|with (?:unit |integration )?tests)\b/i.test(
    task,
  )
    ? "team"
    : "solo"
}

export function validatePlan(value: unknown, max: number): Task[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max)
    throw new Error(`Provide 1–${max} independent tasks`)
  const owners = new Set<string>()
  return value.map((task) => {
    if (
      typeof task?.goal !== "string" ||
      !task.goal.trim() ||
      task.goal.length > 3000 ||
      !Array.isArray(task.files) ||
      task.files.length > 12
    )
      throw new Error("Invalid task goal or file list")
    const files = task.files.map((file: unknown) => {
      if (
        typeof file !== "string" ||
        file.length > 240 ||
        !/^[\w.][\w./ -]*$/.test(file) ||
        file
          .split("/")
          .some(
            (x) =>
              !x ||
              x.trim() !== x ||
              x.startsWith("-") ||
              x === "." ||
              x === ".." ||
              /^(?:\.git|\.opencode|\.env(?:\..*)?|opencode\.jsonc?|\.gitattributes)$/i.test(x),
          )
      )
        throw new Error("Use exact, safe repository-relative files")
      const key = file.toLowerCase()
      for (const other of owners) {
        if (key === other || key.startsWith(other + "/") || other.startsWith(key + "/"))
          throw new Error(`Conflicting file ownership: ${file}`)
      }
      owners.add(key)
      return file
    })
    return { goal: task.goal.trim(), files, ...generation(task) }
  })
}

export function workerRules(files: string[]) {
  const allow = (action: string, resource = "*") => ({ action, resource, effect: "allow" as const })
  const deny = (action: string, resource = "*") => ({ action, resource, effect: "deny" as const })
  return [
    deny("*"),
    allow("glob"),
    allow("grep"),
    allow("read"),
    deny("read", "*.env"),
    deny("read", "*.env.*"),
    deny("read", "*.pem"),
    ...files.map((f) => allow("edit", f)),
  ]
}

export function pass(text: string) {
  return /^PASS[ \t]*(?:\r?\n|$)/.test(text.trim())
}

export function readOnly(text: string) {
  return (
    /^(?:(?:please|can you|could you)\s+)*(?:review|audit|inspect|explain|analy[sz]e|explore|summari[sz]e)\b/i.test(
      text.trim(),
    ) ||
    /\bread[- ]only\b|\bno (?:edits|changes|writes)\b|\b(?:do not|don't|without)\s+(?:edit|modify|change|write|editing|modifying|changing|writing)(?:\s+(?:any |the )?(?:files|code|anything))?\s*(?:[.!;,]|$)/i.test(
      text,
    )
  )
}

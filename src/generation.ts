export const efforts = ["auto", "none", "minimal", "low", "medium", "high", "xhigh"] as const
export type Generation = { thinking?: (typeof efforts)[number]; maxTokens?: number }
export type Limits = Partial<
  Record<"lead" | "scout" | "coder" | "reviewer" | "tester" | "rescue", Generation>
>

export function generation(value: unknown): Generation {
  if (value === undefined) return {}
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Expected generation options")
  const { thinking, maxTokens } = value as Generation
  if (thinking !== undefined && !efforts.includes(thinking))
    throw Error(`Use --thinking ${efforts.join("|")}`)
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 1048576))
    throw Error("Use --max-tokens with an integer between 1 and 1048576")
  return { ...(thinking && { thinking }), ...(maxTokens && { maxTokens }) }
}

export function limits(value: unknown): Limits {
  if (value === undefined) return {}
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Expected per-role generation settings")
  return Object.fromEntries(
    Object.entries(value).map(([role, v]) => {
      if (
        !["lead", "scout", "coder", "reviewer", "tester", "rescue"].includes(role) ||
        !v ||
        typeof v !== "object" ||
        Object.keys(v).some((k) => !["thinking", "maxTokens"].includes(k))
      )
        throw Error(`Invalid generation settings for ${role}`)
      return [role, generation(v)]
    }),
  )
}

export function flags(text: string) {
  let rest = text.trimStart()
  const values: Generation = {}
  while (rest.startsWith("--")) {
    const flag = /^--(thinking|max-tokens)(?:=|\s+)(\S+)(?:\s+|$)/.exec(rest)
    if (!flag) throw Error("Expected --thinking <effort> or --max-tokens <integer> before the task")
    if (flag[1] === "thinking") Object.assign(values, generation({ thinking: flag[2] }))
    else Object.assign(values, generation({ maxTokens: /^\d+$/.test(flag[2]) ? Number(flag[2]) : NaN }))
    rest = rest.slice(flag[0].length)
  }
  if (!rest.trim()) throw Error("Provide a task after the generation options")
  return { text: rest, values }
}

export function select(
  defaults: Generation = {},
  request: Generation = {},
  task: Generation = {},
): Generation {
  const thinking = [request.thinking, task.thinking, defaults.thinking].find((v) => v && v !== "auto")
  const cap = Math.min(
    defaults.maxTokens ?? Infinity,
    request.maxTokens ?? Infinity,
    task.maxTokens ?? Infinity,
  )
  return { ...(thinking && { thinking }), ...(Number.isFinite(cap) && { maxTokens: cap }) }
}

export function applyGeneration(options: Record<string, unknown>, selected: Generation) {
  if (selected.maxTokens)
    options.maxTokens =
      typeof options.maxTokens === "number" && options.maxTokens > 0
        ? Math.min(options.maxTokens, selected.maxTokens)
        : selected.maxTokens
  if (selected.thinking && selected.thinking !== "auto") options.reasoningEffort = selected.thinking
}

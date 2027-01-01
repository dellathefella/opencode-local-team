// Scripted OpenAI-compatible mock for the local-team smoke test.
// Node >= 22, stdlib only. Loopback only. No real inference.
//
// Contract (see README.md):
//   lead  (mock/lead)   initial multi-file prompt -> local_team tool call
//                       after a tool result        -> "FINISHED"
//   worker (mock/worker) ROLE:SCOUT                -> "Use hello.txt"
//                       ROLE:CODER (no tool yet)   -> edit hello.txt hello->world
//                       ROLE:CODER (tool result)   -> "DONE"
//                       ROLE:REVIEWER / ROLE:TESTER -> "PASS"
//   ordinary question   "2+2"                      -> "4"
// Handles both stream:true (SSE) and non-streaming chat completions,
// plus GET /v1/models. Every request is recorded on server.requests.

import { createServer } from "node:http"

export const MOCK_MODELS = ["lead", "worker"]

function flattenMessages(messages) {
  return messages
    .map((m) => {
      const parts = []
      if (typeof m.content === "string") parts.push(m.content)
      else if (Array.isArray(m.content)) {
        for (const p of m.content) if (typeof p?.text === "string") parts.push(p.text)
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls)
          parts.push(`TOOL_CALL:${tc.function?.name ?? ""}:${tc.function?.arguments ?? ""}`)
      }
      return parts.join("\n")
    })
    .join("\n")
}

function roleOf(text) {
  const m = text.match(/ROLE:(SCOUT|CODER|REVIEWER|TESTER)\b/)
  return m ? m[1] : null
}

function hasToolResult(messages) {
  return messages.some((m) => m.role === "tool" || m.role === "function")
}

/** Decide the scripted reply for one chat-completions request. */
export function decide(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const text = flattenMessages(messages)
  const role = roleOf(text)
  const model = String(body.model ?? "")

  if (body.tools?.some((t) => t.function.name === "team_wait")) {
    if (/cancel checkpoint/i.test(text))
      return { kind: "tool", name: "team_cancel", arguments: { target: "all" } }
    return { kind: "tool", name: "team_wait", arguments: {} }
  }

  if (role === "SCOUT") return { kind: "text", content: "Use hello.txt" }
  if (role === "REVIEWER" || role === "TESTER") return { kind: "text", content: "PASS" }
  if (role === "CODER") {
    if (hasToolResult(messages) || text.includes("A previous session was interrupted."))
      return { kind: "text", content: "DONE" }
    return {
      kind: "tool",
      name: "edit",
      arguments: { path: "hello.txt", oldString: "hello", newString: "world" },
    }
  }
  if (/solo override example/i.test(text)) return { kind: "text", content: "SOLO-OK" }

  // Lead: first turn of the multi-file prompt -> delegate via local_team.
  if (/Implement a feature across multiple files/i.test(text) && !hasToolResult(messages)) {
    return {
      kind: "tool",
      name: "local_team",
      arguments: { tasks: [{ goal: "Change hello.txt to world", files: ["hello.txt"] }] },
    }
  }
  // Lead: a tool result came back -> finish.
  if (hasToolResult(messages)) return { kind: "text", content: "FINISHED" }
  if (/2\s*\+\s*2/.test(text)) return { kind: "text", content: "4" }
  if (model.endsWith("/worker") || model === "worker") return { kind: "text", content: "Use hello.txt" }
  return { kind: "text", content: "mock-ok" }
}

function completionBody(body, decision, id) {
  const base = {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model ?? "lead",
    choices: [],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
  if (decision.kind === "tool") {
    base.choices = [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call_${id}`,
              type: "function",
              function: { name: decision.name, arguments: JSON.stringify(decision.arguments) },
            },
          ],
        },
      },
    ]
  } else {
    base.choices = [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: decision.content },
      },
    ]
  }
  return base
}

function sendJson(res, status, payload) {
  const data = JSON.stringify(payload)
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) })
  res.end(data)
}

function sendSse(res, body, decision, id) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  })
  const chunk = (delta, finishReason = null) => {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: body.model ?? "lead",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`,
    )
  }
  if (decision.kind === "tool") {
    chunk({
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: `call_${id}`,
          type: "function",
          function: { name: decision.name, arguments: JSON.stringify(decision.arguments) },
        },
      ],
    })
    chunk({}, "tool_calls")
  } else {
    chunk({ role: "assistant", content: decision.content })
    chunk({}, "stop")
  }
  res.write("data: [DONE]\n\n")
  res.end()
}

export function createMockServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/health") {
      server.healthChecks++
      return server.healthy()
        ? sendJson(res, 200, { status: "ok" })
        : sendJson(res, 503, { status: "offline" })
    }
    if (req.method === "GET" && url.pathname === "/metrics") {
      const n = ++server.scrapes
      if (server.idle)
        return res.end("limen_active_requests 0\nlimen_waiting_requests 0\nlimen_completion_tokens_total 0\n")
      // A slow pair of requests, a mixed prefill, then two pure decode windows.
      const tokens = n === 1 ? 0 : 10 + (n - 2) * 150
      const filling = n === 3 ? 1 : 0
      res.writeHead(200, { "content-type": "text/plain" })
      return res.end(
        `limen_active_requests 2
limen_waiting_requests 0
limen_requests_prefilling ${filling}
limen_requests_decoding ${2 - filling}
limen_prefill_tokens_remaining ${4096 * filling}
limen_prefill_tokens_total ${n < 3 ? 0 : n === 3 ? 4096 : 8192}
limen_completion_tokens_total ${tokens}\n`,
      )
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      return sendJson(res, 200, {
        object: "list",
        data: MOCK_MODELS.map((id) => ({ id, object: "model", created: 0, owned_by: "mock" })),
      })
    }
    if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      return sendJson(res, 404, { error: { message: `mock: no route ${req.method} ${url.pathname}` } })
    }
    let raw = ""
    req.on("data", (c) => {
      raw += c
    })
    req.on("error", () => sendJson(res, 400, { error: { message: "mock: bad request body" } }))
    req.on("end", () => {
      let body
      try {
        body = JSON.parse(raw || "{}")
      } catch {
        return sendJson(res, 400, { error: { message: "mock: invalid JSON" } })
      }
      const decision = decide(body)
      if (server.reject?.(body, decision)) {
        server.rejected++
        return sendJson(res, 503, { error: { message: "unavailable" } })
      }
      server.requests.push({
        model: body.model,
        stream: Boolean(body.stream),
        decision,
        body,
        scrapes: server.scrapes,
      })
      const id = `chatcmpl-mock-${server.requests.length}`
      if (body.stream) sendSse(res, body, decision, id)
      else sendJson(res, 200, completionBody(body, decision, id))
    })
  })
  server.requests = []
  server.scrapes = 0
  server.healthChecks = 0
  server.healthy = () => true
  server.rejected = 0
  server.listen(0, "127.0.0.1")
  return server
}

export function mockBaseUrl(server) {
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("mock server not listening")
  return `http://127.0.0.1:${addr.port}/v1`
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createMockServer()
  server.on("listening", () => console.log(`mock OpenAI-compatible server: ${mockBaseUrl(server)}`))
  const shutdown = () => {
    server.close()
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

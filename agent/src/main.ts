// The agent sidecar.
//
// It runs pi's agent loop and nothing else: it holds the model, it talks to
// the provider, and it forwards every tool call to the Rust backend, which
// does the work and asks the user for approval. The sidecar has no
// filesystem, shell or network access of its own beyond the model provider.
//
// stdout carries the protocol, one JSON object per line. Everything else —
// including anything pi or a dependency prints — goes to stderr, so a stray
// log line cannot corrupt the stream.

import { AgentHarness, InMemorySessionStorage, Session } from "@earendil-works/pi-agent-core";
import type { AgentHarnessTool } from "@earendil-works/pi-agent-core";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, Type } from "@earendil-works/pi-ai";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";

import { DEFAULT_MODEL_ID, MODELS, anthropicProviderWithKey, modelById, modelInfo } from "./models.ts";
import { CONTEXT_HEADER, SYSTEM_PROMPT } from "./prompt.ts";
import type { FromSidecar, ToSidecar, ToolSpec } from "./protocol.ts";

// ---------------------------------------------------------------------------
// The protocol channel
// ---------------------------------------------------------------------------

const stdoutWrite = process.stdout.write.bind(process.stdout);

process.stdout.write = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown) => {
  return process.stderr.write(chunk, encoding as BufferEncoding, callback as () => void);
}) as typeof process.stdout.write;

function send(message: FromSidecar): void {
  stdoutWrite(`${JSON.stringify(message)}\n`);
}

function log(message: string): void {
  process.stderr.write(`[agent] ${message}\n`);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface ToolResult {
  ok: boolean;
  content: string;
  error?: string;
  details?: unknown;
}

const models = createModels();

let apiKey: string | null = null;
let provider = "anthropic";
let modelId = DEFAULT_MODEL_ID;
let thinkingLevel: ThinkingLevel = "medium";
let toolSpecs: ToolSpec[] = [];
let session = new Session(new InMemorySessionStorage());
let harness: AgentHarness | null = null;
let activeRequestId: string | null = null;

/** Tool calls waiting for the backend's answer, by call id. */
const waiting = new Map<string, (result: ToolResult) => void>();

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/**
 * The tools the backend offers, as pi tools. Each one asks the backend to do
 * the work; the backend decides whether the user has to approve it first.
 */
function buildTools(specs: ToolSpec[]): AgentHarnessTool<undefined>[] {
  return specs.map((spec) => ({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    // The schema comes from the backend as JSON Schema. Rust validates the
    // arguments against the same schema before it runs anything.
    parameters: Type.Unsafe(spec.parameters as never),
    execute: async (toolCallId: string, params: unknown) => {
      const requestId = activeRequestId ?? "";
      const result = await callBackend({ type: "tool_call", requestId, callId: toolCallId, name: spec.name, arguments: (params ?? {}) as Record<string, unknown> });
      if (!result.ok) {
        // pi turns a thrown error into a tool error the model can react to.
        throw new Error(result.error ?? "The tool failed.");
      }
      return { content: [{ type: "text" as const, text: result.content }], details: result.details ?? {} };
    },
  }));
}

/** Sends a message to the backend and waits for the matching answer. */
function callBackend(message: Extract<FromSidecar, { type: "tool_call" }>): Promise<ToolResult> {
  return new Promise((resolve) => {
    waiting.set(message.callId, resolve);
    send(message);
  });
}

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

/**
 * A scripted provider, so the loop can be exercised without a key.
 *
 * ANALYZER_AGENT_FAUX holds a JSON array of steps, each either
 * `{"tool": {"name": "...", "arguments": {}}}` or `{"text": "..."}`.
 */
interface FauxStep {
  tool?: { name: string; arguments?: Record<string, unknown> };
  text?: string;
}

const fauxScript: FauxStep[] | null = (() => {
  const raw = process.env.ANALYZER_AGENT_FAUX;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as FauxStep[];
  } catch (error) {
    log(`ANALYZER_AGENT_FAUX is not valid JSON: ${String(error)}`);
    return null;
  }
})();

function fauxResponses(steps: FauxStep[]) {
  return steps.map((step, index) => {
    if (step.tool) {
      return fauxAssistantMessage(fauxToolCall(step.tool.name, step.tool.arguments ?? {}, { id: `call-${index + 1}` }), {
        stopReason: "toolUse",
      });
    }
    return fauxAssistantMessage(fauxText(step.text ?? ""));
  });
}

function ensureHarness(): AgentHarness {
  if (harness) return harness;

  let model: Model<any>;

  models.clearProviders();

  if (fauxScript) {
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux" }] });
    faux.setResponses(fauxResponses(fauxScript));
    models.setProvider(faux.provider);
    model = faux.getModel();
  } else {
    const found = modelById(modelId);
    if (!found) throw new Error(`Unknown model: ${modelId}`);
    models.setProvider(anthropicProviderWithKey(() => apiKey));
    model = found;
  }

  harness = new AgentHarness({
    session,
    models,
    model,
    tools: buildTools(toolSpecs),
    systemPrompt: SYSTEM_PROMPT,
    thinkingLevel,
    activeToolNames: toolSpecs.map((spec) => spec.name),
  });

  harness.subscribe((event) => {
    if (event.type !== "message_update") return;
    if (event.assistantMessageEvent.type !== "text_delta") return;
    send({ type: "delta", requestId: activeRequestId ?? "", text: event.assistantMessageEvent.delta });
  });

  return harness;
}

function resetHarness(): void {
  harness = null;
  session = new Session(new InMemorySessionStorage());
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

async function handle(message: ToSidecar): Promise<void> {
  switch (message.type) {
    case "configure": {
      // The key is read when the request goes out, so a new key does not need
      // a new harness. A different model does: the conversation is about the
      // old one, and starting again is the honest thing to do.
      apiKey = message.apiKey;
      const level = (message.thinkingLevel as ThinkingLevel) ?? "medium";
      const modelChanged = message.model !== modelId || message.provider !== provider;
      modelId = message.model;
      provider = message.provider;
      if (modelChanged) {
        resetHarness();
      } else if (harness && level !== thinkingLevel) {
        await harness.setThinkingLevel(level);
      }
      thinkingLevel = level;
      return;
    }
    case "catalogue": {
      toolSpecs = message.tools;
      if (harness) {
        const tools = buildTools(toolSpecs);
        await harness.setTools(tools, tools.map((tool) => tool.name));
      }
      return;
    }
    case "prompt": {
      activeRequestId = message.requestId;
      const text = message.context
        ? `${message.text}\n\n<${CONTEXT_HEADER}>\n${message.context}\n</${CONTEXT_HEADER}>`
        : message.text;
      try {
        await ensureHarness().prompt(text);
        send({ type: "done", requestId: message.requestId });
      } catch (error) {
        send({ type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) });
      } finally {
        activeRequestId = null;
      }
      return;
    }
    case "tool_result": {
      const resolve = waiting.get(message.callId);
      if (resolve) {
        waiting.delete(message.callId);
        resolve({ ok: message.ok, content: message.content, error: message.error, details: message.details });
      }
      return;
    }
    case "steer": {
      await harness?.steer(message.text);
      return;
    }
    case "abort": {
      await harness?.abort();
      return;
    }
    case "reset": {
      resetHarness();
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Reading the protocol
// ---------------------------------------------------------------------------

let buffer = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index).replace(/\r$/, "");
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;

    let message: ToSidecar;
    try {
      message = JSON.parse(line) as ToSidecar;
    } catch (error) {
      log(`bad message: ${String(error)}`);
      continue;
    }
    void handle(message).catch((error) => {
      log(`message failed: ${error instanceof Error ? error.stack : String(error)}`);
      send({
        type: "error",
        requestId: activeRequestId ?? "",
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }
});

// The backend closes the pipe when it wants the sidecar gone. Node exits on
// its own once nothing is left to wait for; calling process.exit here would
// cut off a write still in the pipe's buffer.
process.stdin.on("end", () => {
  log("the backend closed the pipe");
});

// ---------------------------------------------------------------------------
// Ready
// ---------------------------------------------------------------------------

send({
  type: "ready",
  version: "0.1.0",
  node: process.version,
  models: MODELS.map(modelInfo),
});

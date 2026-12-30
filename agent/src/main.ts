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

import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

import { AgentHarness, FileError, InMemorySessionStorage, JsonlSessionStorage, Session } from "@earendil-works/pi-agent-core";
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
let sessionId: string | null = null;
/** Where this project's conversations are kept. Null keeps them in memory only. */
let sessionsDir: string | null = null;
let cwd = process.cwd();
let harness: AgentHarness | null = null;
let activeRequestId: string | null = null;
/**
 * Counts the aborts. A prompt that was still waiting for the turn before it to end when
 * the user stopped the assistant is not started afterwards.
 */
let aborts = 0;
/**
 * The messages that change what a turn runs on, one after the other, so that none of
 * them lands while a turn is in flight.
 */
let queue: Promise<void> = Promise.resolve();

/** Tool calls waiting for the backend's answer, by call id. */
const waiting = new Map<string, { resolve: (result: ToolResult) => void; reject: (error: Error) => void }>();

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
    // The notebook is changed one operation at a time, in the order asked for.
    executionMode: spec.writes ? ("sequential" as const) : undefined,
    execute: async (toolCallId: string, params: unknown, signal?: AbortSignal) => {
      const requestId = activeRequestId ?? "";
      const result = await callBackend(
        { type: "tool_call", requestId, callId: toolCallId, name: spec.name, arguments: (params ?? {}) as Record<string, unknown> },
        signal,
      );
      if (!result.ok) {
        // pi turns a thrown error into a tool error the model can react to.
        throw new Error(result.error ?? "The tool failed.");
      }
      return { content: [{ type: "text" as const, text: result.content }], details: result.details ?? {} };
    },
  }));
}

/** Sends a message to the backend and waits for the matching answer. */
function callBackend(message: Extract<FromSidecar, { type: "tool_call" }>, signal?: AbortSignal): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    // A turn that is stopped does not wait for the tools it asked for. Without this the
    // loop could not finish, and the assistant would stay busy.
    if (signal?.aborted) {
      reject(new Error("The turn was stopped."));
      return;
    }
    const call = { resolve, reject };
    waiting.set(message.callId, call);
    signal?.addEventListener(
      "abort",
      () => {
        if (waiting.delete(message.callId)) call.reject(new Error("The turn was stopped."));
      },
      { once: true },
    );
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
  /** What the provider says went wrong. */
  error?: string;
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
    if (step.error) {
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: step.error });
    }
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
    // ANALYZER_AGENT_FAUX_TPS slows the script down, for tests that need a turn to last.
    const tokensPerSecond = Number(process.env.ANALYZER_AGENT_FAUX_TPS) || undefined;
    const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux" }], tokensPerSecond });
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
    if (event.type === "message_update") {
      if (event.assistantMessageEvent.type === "text_delta") {
        send({ type: "delta", requestId: activeRequestId ?? "", text: event.assistantMessageEvent.delta });
      }
      return;
    }
    if (event.type === "message_end") {
      const message = event.message;
      if (message.role === "assistant" && message.stopReason === "error") {
        // pi puts a provider failure in the message rather than throwing, so this
        // is where a turn that went wrong is found.
        const { kind, message: text } = classify(message.errorMessage ?? "the model could not answer");
        send({ type: "error", requestId: activeRequestId ?? "", message: text, kind });
      }
    }
  });

  return harness;
}

/** What went wrong, in words, and what kind of thing it was. */
function classify(text: string): { kind: string; message: string } {
  const t = text.toLowerCase();
  if (t.includes("401") || t.includes("authentication") || t.includes("unauthorized") || t.includes("api key") || t.includes("x-api-key")) {
    return { kind: "auth", message: "The provider did not accept the API key. Check the key in the assistant's settings." };
  }
  if (t.includes("429") || t.includes("rate limit") || t.includes("rate_limit")) {
    return { kind: "rate_limit", message: "The provider is limiting requests. Wait a moment and try again." };
  }
  if (t.includes("credit") || t.includes("quota") || t.includes("billing") || t.includes("insufficient")) {
    return { kind: "quota", message: "The account has no credit left for this model. Check the provider's billing." };
  }
  if (t.includes("529") || t.includes("503") || t.includes("overloaded")) {
    return { kind: "overloaded", message: "The provider is busy. Try again in a moment." };
  }
  if (t.includes("fetch failed") || t.includes("econnrefused") || t.includes("enotfound") || t.includes("etimedout") || t.includes("timeout") || t.includes("network")) {
    return { kind: "network", message: "The provider could not be reached. Check the connection and try again." };
  }
  return { kind: "unknown", message: text };
}

function resetHarness(): void {
  harness = null;
  session = new Session(new InMemorySessionStorage());
}

/** Throws the conversation away, keeping nothing. */
function newSession(): void {
  resetHarness();
  sessionId = null;
}

/** Opens a conversation that was had before, and says what was said in it. */
async function openSession(id: string): Promise<void> {
  if (!sessionsDir) throw new Error("this project keeps no conversations");
  if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error("that is not a conversation id");
  const storage = await JsonlSessionStorage.open(nodeFs, path.join(sessionsDir, `${id}.jsonl`));
  session = new Session(storage);
  sessionId = id;
  harness = null;
  const context = await session.buildContext();
  send({ type: "session", id, messages: displayMessages(context.messages) });
}

/** Makes sure there is a conversation to hold this turn. */
async function ensureSession(): Promise<void> {
  if (sessionId || !sessionsDir) return;
  const id = randomUUID();
  await fsp.mkdir(sessionsDir, { recursive: true });
  const storage = await JsonlSessionStorage.create(nodeFs, path.join(sessionsDir, `${id}.jsonl`), { cwd, sessionId: id });
  session = new Session(storage);
  sessionId = id;
  harness = null;
  send({ type: "session", id, messages: [] });
}

/** What was said, as the pane shows it. */
function displayMessages(messages: { role: string; content?: unknown }[]): { role: string; text: string }[] {
  const out: { role: string; text: string }[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = textOf(message.content);
    if (!text) continue;
    out.push({ role: message.role, text: message.role === "user" ? stripContext(text) : text });
  }
  return out;
}

/** The text of a message, whatever shape its content came in. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: { type?: string }) => block?.type === "text")
    .map((block: { text?: string }) => block.text ?? "")
    .join("");
}

/** The state of the app went with the message; it is not part of what the user said. */
function stripContext(text: string): string {
  const at = text.indexOf(`\n\n<${CONTEXT_HEADER}>`);
  return at < 0 ? text : text.slice(0, at);
}

// The filesystem the sessions are kept on. pi's session storage takes this
// rather than reaching for the disk itself, and it only ever reads and writes
// inside the folder the backend named.
type FsResult<T> = { ok: true; value: T } | { ok: false; error: FileError };

function fsFailure(error: unknown, filePath: string): { ok: false; error: FileError } {
  const code = (error as NodeJS.ErrnoException)?.code;
  const kind = code === "ENOENT" ? "not_found" : code === "EACCES" || code === "EPERM" ? "permission_denied" : "unknown";
  return { ok: false, error: new FileError(kind, String(error), filePath) };
}

const nodeFs = {
  async readTextFile(filePath: string): Promise<FsResult<string>> {
    try {
      return { ok: true, value: await fsp.readFile(filePath, "utf8") };
    } catch (error) {
      return fsFailure(error, filePath);
    }
  },
  async readTextLines(filePath: string, options?: { maxLines?: number }): Promise<FsResult<string[]>> {
    try {
      const lines = (await fsp.readFile(filePath, "utf8")).split("\n").filter((line) => line.trim());
      return { ok: true, value: options?.maxLines ? lines.slice(0, options.maxLines) : lines };
    } catch (error) {
      return fsFailure(error, filePath);
    }
  },
  async writeFile(filePath: string, content: string): Promise<FsResult<void>> {
    try {
      await fsp.writeFile(filePath, content);
      return { ok: true, value: undefined };
    } catch (error) {
      return fsFailure(error, filePath);
    }
  },
  async appendFile(filePath: string, content: string): Promise<FsResult<void>> {
    try {
      await fsp.appendFile(filePath, content);
      return { ok: true, value: undefined };
    } catch (error) {
      return fsFailure(error, filePath);
    }
  },
};

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

async function handle(message: ToSidecar, epoch = aborts): Promise<void> {
  switch (message.type) {
    case "configure": {
      // The key is read when the request goes out, so a new key changes nothing
      // here. A different model does: the harness is built again for the next
      // turn, with that model, over the same conversation.
      apiKey = message.apiKey;
      const level = (message.thinkingLevel as ThinkingLevel) ?? "medium";
      const modelChanged = message.model !== modelId || message.provider !== provider;
      modelId = message.model;
      provider = message.provider;
      sessionsDir = message.sessionsDir;
      if (message.cwd) cwd = message.cwd;
      if (modelChanged) {
        harness = null;
      } else if (harness && level !== thinkingLevel) {
        await harness.setThinkingLevel(level);
      }
      thinkingLevel = level;
      return;
    }
    case "session": {
      if (message.action === "new") {
        newSession();
      } else {
        await openSession(message.id);
      }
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
      if (epoch !== aborts) {
        // The user stopped the assistant while this was waiting its turn.
        send({ type: "done", requestId: message.requestId });
        return;
      }
      activeRequestId = message.requestId;
      const text = message.context
        ? `${message.text}\n\n<${CONTEXT_HEADER}>\n${message.context}\n</${CONTEXT_HEADER}>`
        : message.text;
      try {
        await ensureSession();
        await ensureHarness().prompt(text);
        send({ type: "done", requestId: message.requestId });
      } catch (error) {
        send({
          type: "error",
          requestId: message.requestId,
          message: error instanceof Error ? error.message : String(error),
          kind: "unknown",
        });
      } finally {
        activeRequestId = null;
      }
      return;
    }
    case "tool_result": {
      const call = waiting.get(message.callId);
      if (call) {
        waiting.delete(message.callId);
        call.resolve({ ok: message.ok, content: message.content, error: message.error, details: message.details });
      }
      return;
    }
    case "steer": {
      // The turn may have ended between the user's sending this and its arriving.
      try {
        await harness?.steer(message.text);
      } catch (error) {
        log(`steer was not delivered: ${String(error)}`);
        send({
          type: "error",
          requestId: activeRequestId ?? "",
          message: "The assistant had already finished, so that was not sent.",
          kind: "unknown",
        });
      }
      return;
    }
    case "abort": {
      aborts += 1;
      await harness?.abort();
      return;
    }
    case "reset": {
      newSession();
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
    // A tool result, a steer and an abort are for the turn that is running now, so they
    // are handled at once. Everything else changes what the next turn runs on, and waits
    // for the turn before it to end.
    if (message.type === "tool_result" || message.type === "steer" || message.type === "abort") {
      void handle(message).catch(report);
    } else {
      const epoch = aborts;
      queue = queue.then(() => handle(message, epoch)).catch(report);
    }
  }
});

/** What the backend is told when a message could not be handled. */
function report(error: unknown): void {
  log(`message failed: ${error instanceof Error ? error.stack : String(error)}`);
  send({
    type: "error",
    // Not a turn's failure: the turn, if there was one, went on.
    requestId: "",
    message: error instanceof Error ? error.message : String(error),
    kind: "unknown",
  });
}

// The backend closes the pipe when it wants the sidecar gone. Node exits on
// its own once nothing is left to wait for; calling process.exit here would
// cut off a write still in the pipe's buffer.
process.stdin.on("end", () => {
  log("the backend closed the pipe");
});

// ---------------------------------------------------------------------------
// Ready
// ---------------------------------------------------------------------------

// A sidecar whose loop is stuck stops saying so, and the backend stops it.
const heartbeat = setInterval(() => send({ type: "ping" }), 5_000);
heartbeat.unref();

send({
  type: "ready",
  version: "0.1.0",
  node: process.version,
  models: MODELS.map(modelInfo),
  env: Object.keys(process.env).sort(),
});

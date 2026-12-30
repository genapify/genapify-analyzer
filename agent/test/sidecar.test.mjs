// End-to-end test of the sidecar's protocol.
//
// The sidecar is started with a scripted provider, so the whole loop runs
// offline: the model asks for a tool, the test answers it the way the Rust
// backend would, and the model's answer comes back as streamed text.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const bundle = resolve(here, "../dist/agent.js");

/** Drives the sidecar over its protocol, the way the backend does. */
class Sidecar {
  constructor(script = SCRIPT) {
    this.child = spawn(process.execPath, [bundle], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ANALYZER_AGENT_FAUX: JSON.stringify(script) },
    });
    this.messages = [];
    this.waiters = [];
    this.stderr = "";
    this.buffer = "";

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let index = this.buffer.indexOf("\n");
      while (index >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (line) this.receive(JSON.parse(line));
        index = this.buffer.indexOf("\n");
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
  }

  /** Files a message that arrived, and hands it to a waiter if one wants it. */
  receive(message) {
    this.messages.push(message);
    const index = this.waiters.findIndex((waiter) => waiter.matches(message));
    if (index < 0) return;
    const waiter = this.waiters.splice(index, 1)[0];
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** Waits for the next message of a kind, or for the next one that matches. */
  next(type, timeoutMs = 5000) {
    const matches = typeof type === "function" ? type : (message) => message.type === type;
    const seen = this.messages.findIndex(matches);
    if (seen >= 0) return Promise.resolve(this.messages.splice(seen, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter.timer !== timer);
        reject(
          new Error(
            `timed out waiting for ${type}; saw ${this.messages.map((m) => m.type).join(", ")}\n${this.stderr}`,
          ),
        );
      }, timeoutMs);
      this.waiters.push({ matches, resolve, timer });
    });
  }

  /** Waits for the end of a particular turn. */
  nextDone(requestId, timeoutMs = 5000) {
    const matches = (message) => message.type === "done" && message.requestId === requestId;
    const seen = this.messages.findIndex(matches);
    if (seen >= 0) return Promise.resolve(this.messages.splice(seen, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter.timer !== timer);
        reject(new Error(`timed out waiting for the end of ${requestId}\n${this.stderr}`));
      }, timeoutMs);
      this.waiters.push({ matches, resolve, timer });
    });
  }

  /** The answer to a turn: every delta, joined. */
  async answer(requestId) {
    await this.nextDone(requestId);
    return this.messages
      .filter((message) => message.type === "delta" && message.requestId === requestId)
      .map((message) => message.text)
      .join("");
  }

  async stop() {
    this.child.stdin.end();
    const exited = once(this.child, "exit");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 2000);
    await exited;
    clearTimeout(timer);
  }
}

const CONFIGURE = { type: "configure", provider: "anthropic", model: "claude-sonnet-5-6", apiKey: null, thinkingLevel: "off" };

// The model asks for a table, then answers.
const SCRIPT = [
  { tool: { name: "describe_table", arguments: { name: "orders" } } },
  { text: "The orders table has 12,481 rows." },
];

const TOOLS = [
  {
    name: "describe_table",
    label: "Describe table",
    description: "The columns, types and row count of a table.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "The table name" } },
      required: ["name"],
    },
  },
];

test("the sidecar handshakes with the models it offers", async (t) => {
  const sidecar = new Sidecar();
  t.after(() => sidecar.stop());
  const ready = await sidecar.next("ready");
  assert.equal(ready.node, process.version);
  assert.ok(ready.models.length > 0);
  assert.ok(ready.models.some((model) => model.id === "claude-sonnet-5-6"));
});

test("a turn streams text and calls the tools the backend offers", async (t) => {
  const sidecar = new Sidecar();
  t.after(() => sidecar.stop());
  await sidecar.next("ready");

  sidecar.send({ type: "configure", provider: "anthropic", model: "claude-sonnet-5-6", apiKey: null, thinkingLevel: "off" });
  sidecar.send({ type: "catalogue", tools: TOOLS });
  sidecar.send({ type: "prompt", requestId: "r1", text: "What is in the orders table?", context: "notebook: demo" });

  // The model asks for a tool; the backend answers it.
  const call = await sidecar.next("tool_call");
  assert.equal(call.requestId, "r1");
  assert.equal(call.name, "describe_table");
  assert.deepEqual(call.arguments, { name: "orders" });

  sidecar.send({
    type: "tool_result",
    requestId: "r1",
    callId: call.callId,
    ok: true,
    content: "orders: 12,481 rows, 7 columns",
    details: { rows: 12481 },
  });

  const done = await sidecar.next("done");
  assert.equal(done.requestId, "r1");

  const text = sidecar.messages
    .filter((message) => message.type === "delta")
    .map((message) => message.text)
    .join("");
  assert.match(text, /12,481 rows/);
});

test("a tool that fails comes back to the model as an error", async (t) => {
  const sidecar = new Sidecar();
  t.after(() => sidecar.stop());
  await sidecar.next("ready");

  sidecar.send({ ...CONFIGURE, sessionsDir: null, cwd: null });
  sidecar.send({ type: "catalogue", tools: TOOLS });
  sidecar.send({ type: "prompt", requestId: "r2", text: "What is in the orders table?", context: "" });

  const call = await sidecar.next("tool_call");
  sidecar.send({
    type: "tool_result",
    requestId: "r2",
    callId: call.callId,
    ok: false,
    content: "",
    error: "there is no table called orders",
  });

  const done = await sidecar.next("done");
  assert.equal(done.requestId, "r2");
});

test("the conversation carries from one turn to the next", async (t) => {
  const sidecar = new Sidecar([{ text: "first" }, { text: "second" }]);
  t.after(() => sidecar.stop());
  await sidecar.next("ready");

  const configure = { ...CONFIGURE, sessionsDir: null, cwd: null };
  sidecar.send(configure);
  sidecar.send({ type: "prompt", requestId: "r1", text: "one", context: "" });
  assert.equal(await sidecar.answer("r1"), "first");

  // The same model, so the conversation goes on rather than starting again.
  sidecar.send(configure);
  sidecar.send({ type: "prompt", requestId: "r2", text: "two", context: "" });
  assert.equal(await sidecar.answer("r2"), "second");
});

test("a conversation is kept for the project, and can be opened again", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "analyzer-agent-"));
  const sidecar = new Sidecar([{ text: "first" }, { text: "second" }]);
  t.after(async () => {
    await sidecar.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await sidecar.next("ready");

  sidecar.send({ ...CONFIGURE, sessionsDir: dir, cwd: "/projects/demo" });
  sidecar.send({ type: "prompt", requestId: "r1", text: "one", context: "Notebook: demo" });
  assert.equal(await sidecar.answer("r1"), "first");

  // The conversation was written where the backend said it would be.
  const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.equal(files.length, 1);
  const id = files[0].replace(".jsonl", "");
  const created = await sidecar.next("session");
  assert.equal(created.id, id, "the sidecar says which conversation it started");
  assert.deepEqual(created.messages, []);
  const written = await readFile(join(dir, files[0]), "utf8");
  assert.match(written, /"type":"session"/);
  assert.match(written, /"cwd":"\/projects\/demo"/);

  // A second turn goes into the same conversation.
  sidecar.send({ type: "prompt", requestId: "r2", text: "two", context: "" });
  assert.equal(await sidecar.answer("r2"), "second");
  const again = await readFile(join(dir, files[0]), "utf8");
  assert.match(again, /second/);

  // Opening it says what was said, without the state of the app that went along.
  sidecar.send({ type: "session", action: "open", id });
  const opened = await sidecar.next("session");
  assert.equal(opened.id, id);
  assert.deepEqual(opened.messages, [
    { role: "user", text: "one" },
    { role: "assistant", text: "first" },
    { role: "user", text: "two" },
    { role: "assistant", text: "second" },
  ]);
});

test("changing the model keeps the conversation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "analyzer-agent-"));
  const sidecar = new Sidecar([{ text: "first" }, { text: "second" }]);
  t.after(async () => {
    await sidecar.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await sidecar.next("ready");

  sidecar.send({ ...CONFIGURE, sessionsDir: dir, cwd: "/projects/demo" });
  sidecar.send({ type: "prompt", requestId: "r1", text: "one", context: "" });
  await sidecar.answer("r1");
  await sidecar.next("session");

  // Another model, the same conversation: nothing is started again.
  sidecar.send({ ...CONFIGURE, model: "claude-opus-5-6", sessionsDir: dir, cwd: "/projects/demo" });
  sidecar.send({ type: "prompt", requestId: "r2", text: "two", context: "" });
  await sidecar.answer("r2");

  // Both turns are in the one conversation. (The scripted provider starts its
  // script again for the new model, so what the assistant said is not the point.)
  const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.equal(files.length, 1, "one conversation, whatever the model");
  const kept = await readFile(join(dir, files[0]), "utf8");
  assert.match(kept, /"text":"one"/);
  assert.match(kept, /"text":"two"/);
});

test("a new conversation starts with nothing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "analyzer-agent-"));
  const sidecar = new Sidecar([{ text: "first" }, { text: "second" }]);
  t.after(async () => {
    await sidecar.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await sidecar.next("ready");

  sidecar.send({ ...CONFIGURE, sessionsDir: dir, cwd: "/projects/demo" });
  sidecar.send({ type: "prompt", requestId: "r1", text: "one", context: "" });
  await sidecar.answer("r1");
  sidecar.send({ type: "session", action: "new" });
  sidecar.send({ type: "prompt", requestId: "r2", text: "two", context: "" });
  await sidecar.answer("r2");

  const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.equal(files.length, 2, "each conversation is its own file");
});

test("an id that is not a conversation id is refused", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "analyzer-agent-"));
  const sidecar = new Sidecar();
  t.after(async () => {
    await sidecar.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await sidecar.next("ready");
  sidecar.send({ ...CONFIGURE, sessionsDir: dir, cwd: null });
  sidecar.send({ type: "session", action: "open", id: "../../etc/passwd" });
  const error = await sidecar.next("error");
  assert.match(error.message, /conversation id/);
});

test("a failure from the provider is reported with what kind it was", async (t) => {
  const sidecar = new Sidecar([{ error: "401 authentication_error: invalid x-api-key" }]);
  t.after(() => sidecar.stop());
  await sidecar.next("ready");

  sidecar.send({ ...CONFIGURE, sessionsDir: null, cwd: null });
  sidecar.send({ type: "prompt", requestId: "r1", text: "hello", context: "" });
  const error = await sidecar.next("error");
  assert.equal(error.kind, "auth");
  assert.match(error.message, /API key/);
  assert.equal(error.requestId, "r1");
});

test("a message that is not JSON does not stop the sidecar", async (t) => {
  const sidecar = new Sidecar();
  t.after(() => sidecar.stop());
  await sidecar.next("ready");

  sidecar.child.stdin.write("not json\n");
  sidecar.send({ ...CONFIGURE, sessionsDir: null, cwd: null });
  sidecar.send({ type: "catalogue", tools: TOOLS });
  sidecar.send({ type: "prompt", requestId: "r3", text: "hello", context: "" });

  // The sidecar carries on: it still asks for the tool the script calls for.
  const call = await sidecar.next("tool_call");
  assert.equal(call.requestId, "r3");
  sidecar.send({
    type: "tool_result",
    requestId: "r3",
    callId: call.callId,
    ok: true,
    content: "ok",
  });
  const done = await sidecar.next("done");
  assert.equal(done.requestId, "r3");
});

test("a turn that is stopped while a tool is waiting ends, and the next one starts", async (t) => {
  const sidecar = new Sidecar([
    { tool: { name: "describe_table", arguments: { name: "orders" } } },
    { text: "first" },
    { text: "second" },
    { text: "third" },
  ]);
  t.after(() => sidecar.stop());
  await sidecar.next("ready");

  sidecar.send({ ...CONFIGURE, sessionsDir: null, cwd: null });
  sidecar.send({ type: "catalogue", tools: TOOLS });
  sidecar.send({ type: "prompt", requestId: "r1", text: "one", context: "" });
  const call = await sidecar.next("tool_call");

  // The backend never answers the tool: the user stopped the turn.
  sidecar.send({ type: "abort" });
  await sidecar.nextDone("r1");

  // An answer that arrives late is for a call nobody is waiting on.
  sidecar.send({ type: "tool_result", requestId: "r1", callId: call.callId, ok: true, content: "orders: 12,481 rows" });

  // The assistant is not busy: the next messages are answered. (The turn that was
  // stopped asks the scripted provider once more before it gives up, which uses up
  // "first".)
  sidecar.send({ type: "prompt", requestId: "r2", text: "two", context: "" });
  assert.equal(await sidecar.answer("r2"), "second");
  sidecar.send({ type: "prompt", requestId: "r3", text: "three", context: "" });
  assert.equal(await sidecar.answer("r3"), "third");
});

test("a second message waits for the turn in flight to end", async (t) => {
  const sidecar = new Sidecar([
    { tool: { name: "describe_table", arguments: { name: "orders" } } },
    { text: "the first turn is over" },
    { tool: { name: "describe_table", arguments: { name: "customers" } } },
    { text: "the second turn is over" },
  ]);
  t.after(() => sidecar.stop());
  await sidecar.next("ready");

  sidecar.send({ ...CONFIGURE, sessionsDir: null, cwd: null });
  sidecar.send({ type: "catalogue", tools: TOOLS });
  sidecar.send({ type: "prompt", requestId: "r1", text: "one", context: "" });
  const first = await sidecar.next("tool_call");
  assert.equal(first.requestId, "r1");

  // The backend sends another message before the first turn has ended.
  sidecar.send({ type: "prompt", requestId: "r2", text: "two", context: "" });
  sidecar.send({ type: "tool_result", requestId: "r1", callId: first.callId, ok: true, content: "orders: 12,481 rows" });
  assert.equal(await sidecar.answer("r1"), "the first turn is over");

  // It runs after it, not beside it.
  const second = await sidecar.next((message) => message.type === "tool_call" && message.requestId === "r2");
  assert.equal(second.requestId, "r2");
  assert.deepEqual(second.arguments, { name: "customers" });
  sidecar.send({ type: "tool_result", requestId: "r2", callId: second.callId, ok: true, content: "customers: 310 rows" });
  assert.equal(await sidecar.answer("r2"), "the second turn is over");
});

test("a message that was waiting when the assistant was stopped is not started", async (t) => {
  const sidecar = new Sidecar([
    { tool: { name: "describe_table", arguments: { name: "orders" } } },
    { text: "first" },
    { text: "second" },
    { text: "third" },
  ]);
  t.after(() => sidecar.stop());
  await sidecar.next("ready");

  sidecar.send({ ...CONFIGURE, sessionsDir: null, cwd: null });
  sidecar.send({ type: "catalogue", tools: TOOLS });
  sidecar.send({ type: "prompt", requestId: "r1", text: "one", context: "" });
  await sidecar.next("tool_call");
  sidecar.send({ type: "prompt", requestId: "r2", text: "two", context: "" });

  // The user stops the assistant while the second message is still waiting.
  sidecar.send({ type: "abort" });
  await sidecar.nextDone("r1");
  await sidecar.nextDone("r2");
  const said = sidecar.messages.filter((message) => message.requestId === "r2" && message.type !== "done");
  assert.deepEqual(said, [], "the stopped message asked for nothing and said nothing");

  // The one after it is answered. (The turn that was stopped asked the scripted provider
  // once more before it gave up, which used up "first".)
  sidecar.send({ type: "prompt", requestId: "r3", text: "three", context: "" });
  assert.equal(await sidecar.answer("r3"), "second");
});

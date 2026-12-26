// End-to-end test of the sidecar's protocol.
//
// The sidecar is started with a scripted provider, so the whole loop runs
// offline: the model asks for a tool, the test answers it the way the Rust
// backend would, and the model's answer comes back as streamed text.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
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

  /** Waits for the next message of a kind. */
  next(type, timeoutMs = 5000) {
    const matches = (message) => message.type === type;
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

  sidecar.send({ type: "configure", provider: "anthropic", model: "claude-sonnet-5-6", apiKey: null, thinkingLevel: "off" });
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

  const configure = { type: "configure", provider: "anthropic", model: "claude-sonnet-5-6", apiKey: null, thinkingLevel: "off" };
  sidecar.send(configure);
  sidecar.send({ type: "prompt", requestId: "r1", text: "one", context: "" });
  assert.equal(await sidecar.answer("r1"), "first");

  // The same model, so the conversation goes on rather than starting again.
  sidecar.send(configure);
  sidecar.send({ type: "prompt", requestId: "r2", text: "two", context: "" });
  assert.equal(await sidecar.answer("r2"), "second");
});

test("a message that is not JSON does not stop the sidecar", async (t) => {
  const sidecar = new Sidecar();
  t.after(() => sidecar.stop());
  await sidecar.next("ready");

  sidecar.child.stdin.write("not json\n");
  sidecar.send({ type: "configure", provider: "anthropic", model: "claude-sonnet-5-6", apiKey: null, thinkingLevel: "off" });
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

// The wire between the Rust backend and this sidecar.
//
// Newline-delimited JSON on stdin and stdout. Every message is one line.
// The Rust side mirrors these types in `src-tauri/src/agent.rs`.

/** A tool the backend offers the model. The schema is JSON Schema. */
export interface ToolSpec {
  name: string;
  label: string;
  description: string;
  /** Whether it changes the notebook, the files or what the app has open. */
  writes?: boolean;
  parameters: Record<string, unknown>;
}

/** A model the assistant can be pointed at. */
export interface ModelInfo {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
}

export type ToSidecar =
  | {
      type: "configure";
      provider: string;
      model: string;
      /** The key for this turn, or null to talk to the provider without one. */
      apiKey: string | null;
      thinkingLevel: string;
      /** Where this project's conversations are kept, or null to keep none. */
      sessionsDir: string | null;
      cwd: string | null;
    }
  | { type: "session"; action: "open"; id: string }
  | { type: "session"; action: "new" }
  | { type: "catalogue"; tools: ToolSpec[] }
  | {
      type: "prompt";
      requestId: string;
      text: string;
      /** The state of the app when the turn started: notebook, catalog, files. */
      context: string;
    }
  | {
      type: "tool_result";
      requestId: string;
      callId: string;
      ok: boolean;
      content: string;
      error?: string;
      details?: unknown;
    }
  | { type: "steer"; text: string }
  | { type: "abort" }
  | { type: "reset" };

export type FromSidecar =
  | { type: "ready"; version: string; node: string; models: ModelInfo[]; env: string[] }
  /** The sidecar is alive. Silence for too long means it is stuck. */
  | { type: "ping" }
  | { type: "delta"; requestId: string; text: string }
  | {
      type: "tool_call";
      requestId: string;
      callId: string;
      name: string;
      arguments: Record<string, unknown>;
    }
  | { type: "done"; requestId: string }
  | { type: "error"; requestId: string; message: string; kind: string }
  /** The conversation in use, and what was said in it. */
  | { type: "session"; id: string; messages: { role: string; text: string }[] };

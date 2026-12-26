// The models the assistant can use.
//
// The app owns this list rather than borrowing pi's generated catalog, so it
// does not change under us and the model picker shows exactly what is
// supported. Context windows, output limits and prices match pi's own
// catalog for these models.

import { createProvider, type Model, type Provider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import type { ApiKeyAuth } from "@earendil-works/pi-ai";

import type { ModelInfo } from "./protocol.ts";

export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";

/** What every model here shares. */
const BASE: Omit<
  Model<"anthropic-messages">,
  "id" | "name" | "cost" | "contextWindow" | "maxTokens" | "thinkingLevelMap" | "compat"
> = {
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: ANTHROPIC_BASE_URL,
  reasoning: true,
  input: ["text", "image"],
};

/** The models the app offers, cheapest and quickest first is not implied. */
export const MODELS: Model<"anthropic-messages">[] = [
  {
    ...BASE,
    id: "claude-opus-5-6",
    name: "Claude Opus 5.6",
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thinkingLevelMap: {
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
      off: null,
    },
    compat: {
      forceAdaptiveThinking: true,
      supportsTemperature: false,
      supportsStrictTools: true,
    },
  },
  {
    ...BASE,
    id: "claude-sonnet-5-6",
    name: "Claude Sonnet 5.6",
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thinkingLevelMap: {
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
      off: null,
    },
    compat: {
      forceAdaptiveThinking: true,
      supportsTemperature: false,
      supportsStrictTools: true,
    },
  },
  {
    ...BASE,
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    cost: {
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
      tiers: [
        {
          inputTokensAbove: 100_000,
          input: 0.5,
          output: 2.5,
          cacheRead: 0.05,
          cacheWrite: 0.625,
        },
      ],
    },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thinkingLevelMap: {
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    },
    compat: {
      forceAdaptiveThinking: true,
      supportsTemperature: false,
      supportsStrictTools: true,
    },
  },
  {
    ...BASE,
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thinkingLevelMap: { xhigh: "xhigh", max: "max", off: null },
    compat: {
      forceAdaptiveThinking: true,
      supportsStrictTools: true,
    },
  },
];

export const DEFAULT_MODEL_ID = "claude-sonnet-5-6";

export function modelInfo(model: Model<"anthropic-messages">): ModelInfo {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
}

export function modelById(id: string): Model<"anthropic-messages"> | undefined {
  return MODELS.find((model) => model.id === id);
}

/**
 * The Anthropic provider, with the key supplied by the backend for this turn.
 *
 * pi resolves a provider's key from a credential store or from the
 * environment. The harness's stream options cannot carry either, so the
 * sidecar hands pi a resolver of its own and the key never reaches
 * `process.env`.
 */
export function anthropicProviderWithKey(readKey: () => string | null): Provider<"anthropic-messages"> {
  const auth: ApiKeyAuth = {
    name: "Analyzer keychain",
    login: async () => {
      throw new Error("Sign in is not supported. Add the API key in the app's settings.");
    },
    resolve: async ({ credential }) => {
      const key = credential?.key ?? readKey();
      if (!key) return undefined;
      return { auth: { apiKey: key }, source: "analyzer keychain" };
    },
  };

  return createProvider({
    id: "anthropic",
    name: "Anthropic",
    baseUrl: ANTHROPIC_BASE_URL,
    auth: { apiKey: auth },
    models: MODELS,
    api: anthropicMessagesApi(),
  });
}

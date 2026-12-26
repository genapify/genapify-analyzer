// Writes tsconfig.paths.json so TypeScript finds pi's source.
//
// pi is not an installed package here: it is a checkout, bundled from source.
// The build resolves it with an esbuild plugin; TypeScript needs the same
// mapping, and both should come from one place, PI_REPO.

import { existsSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "..");
const piRepo = resolve(process.env.PI_REPO ?? "/Users/hwx/Desktop/dev/github-repos/pi");

const agentEntry = resolve(piRepo, "packages/agent/src/index.ts");
const aiEntry = resolve(piRepo, "packages/ai/src/index.ts");
const aiSrc = resolve(piRepo, "packages/ai/src");

for (const path of [agentEntry, aiEntry]) {
  if (!existsSync(path)) {
    console.error(`pi is not where PI_REPO says it is: ${path} is missing.`);
    console.error("Set PI_REPO to the pi checkout.");
    process.exit(1);
  }
}

/** TypeScript wants forward slashes, even on Windows. */
const fromRoot = (path) => relative(packageRoot, path).split(sep).join("/");

/**
 * The packages pi's source imports.
 *
 * pi's files live outside this project, so TypeScript looks for their
 * dependencies next to them and finds nothing. Pointing each one at this
 * package's own node_modules fixes that.
 */
const piDependencies = [
  "@anthropic-ai/sdk",
  "@aws-sdk/client-bedrock-runtime",
  "@google/genai",
  "@mistralai/mistralai",
  "@opentelemetry/api",
  "@smithy/node-http-handler",
  "@smithy/types",
  "diff",
  "http-proxy-agent",
  "https-proxy-agent",
  "ignore",
  "openai",
  "partial-json",
  "typebox",
  "yaml",
];

const paths = {
  "@earendil-works/pi-agent-core": [fromRoot(agentEntry)],
  "@earendil-works/pi-ai": [fromRoot(aiEntry)],
  "@earendil-works/pi-ai/*": [`${fromRoot(aiSrc)}/*`],
};

for (const name of piDependencies) {
  // Absolute: pi's files sit outside this project, and TypeScript resolves a
  // relative target against them rather than against this config.
  paths[name] = [resolve(packageRoot, "node_modules", name)];
  paths[`${name}/*`] = [resolve(packageRoot, "node_modules", name, "*")];
}

/**
 * Some of those packages are imported by subpath, and a paths target that is
 * a directory does not follow the package's exports map. These point at the
 * declaration files themselves.
 */
const subpaths = {
  "typebox/compile": "typebox/build/compile/index.d.mts",
  "typebox/error": "typebox/build/error/index.d.mts",
  "typebox/value": "typebox/build/value/index.d.mts",
  "@mistralai/mistralai/models/components": "@mistralai/mistralai/esm/models/components/index.d.ts",
};

for (const [specifier, file] of Object.entries(subpaths)) {
  paths[specifier] = [resolve(packageRoot, "node_modules", file)];
}

const config = {
  compilerOptions: { paths },
};

writeFileSync(resolve(packageRoot, "tsconfig.paths.json"), `${JSON.stringify(config, null, 2)}\n`);

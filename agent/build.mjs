// Builds the agent sidecar into one file that Node runs.
//
// pi is consumed as source from a local checkout, aliased to its package
// entry points. The path comes from PI_REPO so a build machine without the
// checkout fails loudly rather than silently using different code.

import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build, context } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const piRepo = resolve(process.env.PI_REPO ?? "/Users/hwx/Desktop/dev/github-repos/pi");

const agentEntry = resolve(piRepo, "packages/agent/src/index.ts");
const aiEntry = resolve(piRepo, "packages/ai/src/index.ts");
const aiSrc = resolve(piRepo, "packages/ai/src");

for (const path of [agentEntry, aiEntry]) {
  if (!existsSync(path)) {
    console.error(`pi is not where PI_REPO says it is: ${path} is missing.`);
    console.error("Set PI_REPO to the pi checkout, for example:");
    console.error("  PI_REPO=/path/to/pi pnpm --filter analyzer-agent build");
    process.exit(1);
  }
}

/** Finds the file a pi specifier points at, trying the extensions pi uses. */
function resolvePiFile(base) {
  for (const suffix of ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts"]) {
    const candidate = `${base}${suffix}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return base;
}

/** pi is TypeScript source, so its specifiers resolve to files, not packages. */
const piSource = {
  name: "pi-source",
  setup(build) {
    build.onResolve({ filter: /^@earendil-works\/pi-agent-core$/ }, () => ({ path: agentEntry }));
    build.onResolve({ filter: /^@earendil-works\/pi-ai$/ }, () => ({ path: aiEntry }));
    build.onResolve({ filter: /^@earendil-works\/pi-ai\// }, (args) => ({
      path: resolvePiFile(resolve(aiSrc, args.path.slice("@earendil-works/pi-ai/".length))),
    }));
  },
};

/**
 * Only Node's own modules stay external. Everything else goes into the file, so that it runs
 * on its own inside the app, where there is no node_modules beside it.
 */
const external = ["node:*"];

const options = {
  entryPoints: [resolve(here, "src/main.ts")],
  outfile: resolve(here, "dist/agent.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  logLevel: "info",
  // pi's relative imports carry explicit .ts extensions.
  resolveExtensions: [".ts", ".tsx", ".js", ".mjs", ".json"],
  // pi's source is outside this project, so the packages it imports are looked up here.
  nodePaths: [resolve(here, "node_modules")],
  plugins: [piSource],
  external,
  banner: {
    js: [
      "import { createRequire as __createRequire } from 'node:module';",
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
};

if (process.argv.includes("--watch")) {
  const ctx = await context(options);
  await ctx.watch();
  console.log("watching");
} else {
  await build(options);
}

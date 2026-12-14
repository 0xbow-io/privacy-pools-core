#!/usr/bin/env node
/* global process, console */
// Fails unless every dependency of the relayer is pinned by the workspace
// yarn.lock and installed at exactly the locked version.
//
// yarn v1 ignores --frozen-lockfile mismatches inside workspaces, so without
// this a package.json change that was never locked would be resolved fresh
// from the registry at image build time.
//
// Usage: node packages/relayer/scripts/check-lockfile.mjs [--production] [repoRoot]
//   --production  after `yarn install --production`: check dependencies only
//                 (devDependencies aren't installed, so there is nothing to compare)
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const production = args.includes("--production");
const rootArg = args.find((a) => !a.startsWith("--"));
const repoRoot = resolve(rootArg ?? join(dirname(fileURLToPath(import.meta.url)), "../../.."));
const relayerDir = join(repoRoot, "packages/relayer");

/** Maps each "name@range" lockfile key to its locked version. */
export function parseLockfile(text) {
  const locked = new Map();
  let keys = [];
  for (const line of text.split("\n")) {
    if (line && !line.startsWith(" ") && !line.startsWith("#") && line.endsWith(":")) {
      keys = line.slice(0, -1).split(", ").map((k) => k.replace(/^"|"$/g, ""));
    } else if (keys.length && line.startsWith("  version ")) {
      const version = line.slice("  version ".length).replace(/^"|"$/g, "");
      for (const key of keys) locked.set(key, version);
      keys = [];
    }
  }
  return locked;
}

function installedVersion(name) {
  for (const base of [relayerDir, repoRoot]) {
    const manifest = join(base, "node_modules", name, "package.json");
    if (existsSync(manifest)) return JSON.parse(readFileSync(manifest, "utf8")).version;
  }
  return undefined;
}

const locked = parseLockfile(readFileSync(join(repoRoot, "yarn.lock"), "utf8"));
const manifest = JSON.parse(readFileSync(join(relayerDir, "package.json"), "utf8"));
const deps = production
  ? { ...manifest.dependencies }
  : { ...manifest.dependencies, ...manifest.devDependencies };

const problems = [];
for (const [name, range] of Object.entries(deps)) {
  const version = locked.get(`${name}@${range}`);
  if (version === undefined) {
    problems.push(`${name}@${range} is not in yarn.lock (run yarn install and commit yarn.lock)`);
    continue;
  }
  const installed = installedVersion(name);
  if (installed !== undefined && installed !== version) {
    problems.push(`${name}: installed ${installed}, yarn.lock pins ${version}`);
  }
}

if (problems.length) {
  console.error(`yarn.lock check failed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`yarn.lock check passed (${Object.keys(deps).length} relayer dependencies pinned)`);

#!/usr/bin/env node
/**
 * Junction-safe launcher for compiled `dist/` entrypoints bundled alongside `agy-plugin/`.
 *
 * Antigravity loads global plugins from `~/.gemini/config/plugins/dsh-agy-bridge`,
 * which is typically a directory Junction pointing to `<repo>/agy-plugin`.
 * Resolving `realpathSync` on this script's own path locates `<repo>/dist/...`
 * reliably from ANY workspace without hardcoding repo paths or breaking on Junctions.
 *
 * Usage:
 *   node <plugin-dir>/scripts/run-dist.mjs wait --session <id> --after-seq <n> ...
 *   node <plugin-dir>/scripts/run-dist.mjs register
 *   node <plugin-dir>/scripts/run-dist.mjs mcp
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TARGETS = {
  wait: ['dist', 'cli', 'wait.js'],
  register: ['dist', 'cli', 'agy-register.js'],
  mcp: ['dist', 'mcp-proxy', 'index.js'],
};

const subcommand = process.argv[2];
if (!subcommand || !(subcommand in TARGETS)) {
  process.stderr.write(
    `Usage: node run-dist.mjs <${Object.keys(TARGETS).join('|')}> [args...]\n`,
  );
  process.exit(1);
}

const realScriptPath = realpathSync(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(path.dirname(realScriptPath), '..', '..');
const targetPath = path.join(repoRoot, ...TARGETS[subcommand]);

// Shift argv so target entrypoint sees its own path at argv[1] and clean flags from argv[2..].
process.argv = [process.argv[0], targetPath, ...process.argv.slice(3)];
await import(pathToFileURL(targetPath).href);

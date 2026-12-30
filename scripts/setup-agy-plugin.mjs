#!/usr/bin/env node
/**
 * Zero-dependency portable setup helper for the bundled Antigravity MCP config.
 *
 * Computes the bridge proxy path from this script's real repository location
 * and updates `agy-plugin/mcp_config.json` (preserving other MCP servers).
 * Pass `--dry-run` to print the proposed JSON without touching any file.
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_NAME = 'dsh-agy-bridge';
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeProxyPath(repoRoot) {
  return path
    .resolve(repoRoot, 'dist', 'mcp-proxy', 'index.js')
    .split(path.sep)
    .join('/');
}

function configPaths(repoRoot) {
  return {
    repoRoot: path.resolve(repoRoot),
    configPath: path.resolve(repoRoot, 'agy-plugin', 'mcp_config.json'),
  };
}

export function buildMcpConfig(repoRoot = DEFAULT_REPO_ROOT) {
  return {
    mcpServers: {
      [SERVER_NAME]: {
        command: 'node',
        args: [normalizeProxyPath(repoRoot)],
      },
    },
  };
}

export function mergeMcpConfig(existing, repoRoot = DEFAULT_REPO_ROOT) {
  const base = isRecord(existing) ? { ...existing } : {};
  if (base.mcpServers !== undefined && !isRecord(base.mcpServers)) {
    throw new Error('agy-plugin/mcp_config.json: "mcpServers" must be a JSON object.');
  }
  const servers = isRecord(base.mcpServers) ? { ...base.mcpServers } : {};
  const previous = isRecord(servers[SERVER_NAME]) ? servers[SERVER_NAME] : {};
  servers[SERVER_NAME] = {
    ...previous,
    command: 'node',
    args: [normalizeProxyPath(repoRoot)],
  };
  return { ...base, mcpServers: servers };
}

async function readExistingConfig(configPath) {
  let raw;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error('top-level value must be a JSON object');
    }
    return parsed;
  } catch (error) {
    throw new Error(
      `Cannot update ${configPath}: existing file is not valid JSON (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
}

function parseArgs(argv) {
  let dryRun = false;
  let help = false;
  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dryRun, help };
}

function usage() {
  return 'Usage: node scripts/setup-agy-plugin.mjs [--dry-run]\n';
}

async function writeConfigAtomic(configPath, text) {
  await mkdir(path.dirname(configPath), { recursive: true });
  const tempPath = `${configPath}.${process.pid}.tmp`;
  try {
    await writeFile(tempPath, text, 'utf8');
    await rename(tempPath, configPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function main(
  argv = process.argv.slice(2),
  options = {},
) {
  const { dryRun, help } = parseArgs(argv);
  if (help) {
    process.stdout.write(usage());
    return { dryRun, config: undefined };
  }
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const { configPath } = configPaths(repoRoot);
  const existing = await readExistingConfig(configPath);
  const config = mergeMcpConfig(existing, repoRoot);
  const text = JSON.stringify(config, null, 2) + '\n';
  if (dryRun) {
    process.stdout.write(text);
    return { dryRun, config };
  }
  await writeConfigAtomic(configPath, text);
  process.stdout.write(`Updated ${configPath}\n`);
  return { dryRun, config };
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  let invoked;
  try {
    invoked = path.resolve(process.argv[1]);
  } catch {
    return false;
  }
  const self = path.resolve(SCRIPT_PATH);
  return process.platform === 'win32'
    ? invoked.toLowerCase() === self.toLowerCase()
    : invoked === self;
}

if (isEntrypoint()) {
  main().catch((error) => {
    process.stderr.write(
      `setup-agy-plugin: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}

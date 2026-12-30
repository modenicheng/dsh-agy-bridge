#!/usr/bin/env node
/**
 * Zero-dependency AGY SessionStart hook / CLI.
 *
 * Reads hook JSON from stdin, combines it with the AGY environment, and pushes
 * an in-memory endpoint registration through the local DSH Named Pipe. It is
 * deliberately best-effort: stdout is always exactly `{}` and the process
 * exits 0, even on malformed input, a missing pipe, or a slow/hung AGY hook.
 */

import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { BridgePipeClient } from '../shared/protocol.ts';
import {
  normalizeAgyLoopbackAddress,
  type AgyRegisterEndpointParams,
} from '../plugin/agy-client.ts';
import {
  isValidAgyConversationId,
  resolveAgyAppDataDir,
} from '../plugin/agy-transcript.ts';

export const AGY_REGISTER_METHOD = 'agy_register_endpoint';
export const AGY_HOOK_OVERALL_TIMEOUT_MS = 3_500;
export const AGY_HOOK_STDIN_TIMEOUT_MS = 1_200;
export const AGY_HOOK_PIPE_TIMEOUT_MS = 1_200;
const MAX_HOOK_STDIN_BYTES = 256 * 1024;
const MAX_WORKSPACE_PATHS = 100;

export interface AgyRegisterCaller {
  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
}

export interface AgyRegisterRunOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly client?: AgyRegisterCaller;
  readonly discoveryPath?: string;
  readonly overallTimeoutMs?: number;
  readonly stdinTimeoutMs?: number;
  readonly pipeTimeoutMs?: number;
}

export interface AgyRegisterRunResult {
  readonly registered: boolean;
  readonly reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseHookJson(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/');
}

function inferFromPath(rawPath: unknown, conversationId?: string): string | undefined {
  const raw = asNonEmptyString(rawPath);
  if (raw === undefined) return undefined;
  const normalized = normalizeSlashes(raw);
  const segments = normalized.split('/');
  for (let index = 0; index < segments.length - 1; index++) {
    if (segments[index]?.toLowerCase() !== 'brain') continue;
    const candidateId = segments[index + 1];
    if (candidateId === undefined) continue;
    if (conversationId !== undefined && candidateId !== conversationId) continue;
    if (!isValidAgyConversationId(candidateId)) continue;
    const prefix = segments.slice(0, index).join('/');
    if (prefix.length > 0) return prefix;
  }
  for (let index = 0; index < segments.length - 1; index++) {
    if (segments[index]?.toLowerCase() !== '.gemini') continue;
    const product = segments[index + 1]?.toLowerCase();
    if (product?.startsWith('antigravity')) {
      return segments.slice(0, index + 2).join('/');
    }
  }
  return undefined;
}

/**
 * Infer `<appDataDir>` from hook transcriptPath/artifactDirectoryPath. Handles
 * both the real `brain/<id>/...` layout and the documented
 * `.gemini/antigravity/...` product layout, with either slash direction.
 */
export function inferAgyAppDataDirFromHook(hook: unknown): string | undefined {
  if (!isRecord(hook)) return undefined;
  const conversationId = asNonEmptyString(hook.conversationId);
  const validId = conversationId !== undefined && isValidAgyConversationId(conversationId)
    ? conversationId
    : undefined;
  const fromTranscript = inferFromPath(hook.transcriptPath, validId);
  if (fromTranscript !== undefined) return fromTranscript;
  const fromArtifacts = inferFromPath(hook.artifactDirectoryPath, validId);
  if (fromArtifacts !== undefined) return fromArtifacts;
  return undefined;
}

function normalizeWorkspacePaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    paths.push(trimmed);
    if (paths.length >= MAX_WORKSPACE_PATHS) break;
  }
  return paths.length > 0 ? paths : undefined;
}

/**
 * Build the registration payload from hook JSON + env. Returns undefined when
 * the two mandatory AGY env variables are absent or the address is not
 * canonical loopback. No token is ever logged by this module.
 */
export function buildAgyRegisterParamsFromHook(
  hook: unknown,
  env: NodeJS.ProcessEnv = process.env,
): AgyRegisterEndpointParams | undefined {
  const rawAddress = asNonEmptyString(env.ANTIGRAVITY_LS_ADDRESS);
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  if (rawAddress === undefined || typeof token !== 'string' || token.trim().length === 0) {
    return undefined;
  }
  let lsAddress: string;
  try {
    lsAddress = normalizeAgyLoopbackAddress(rawAddress);
  } catch {
    return undefined;
  }
  const payload = isRecord(hook) ? hook : {};
  const projectId = asNonEmptyString(env.ANTIGRAVITY_PROJECT_ID);
  const hookConversationId = asNonEmptyString(payload.conversationId);
  const envConversationId = asNonEmptyString(env.ANTIGRAVITY_CONVERSATION_ID);
  const conversationId = hookConversationId !== undefined && isValidAgyConversationId(hookConversationId)
    ? hookConversationId
    : envConversationId !== undefined && isValidAgyConversationId(envConversationId)
      ? envConversationId
      : undefined;
  const inferredAppDataDir = inferAgyAppDataDirFromHook(payload);
  const envAppDataDir = asNonEmptyString(env.ANTIGRAVITY_APP_DATA_DIR);
  const appDataDir = inferredAppDataDir ?? envAppDataDir;
  const workspacePaths = normalizeWorkspacePaths(payload.workspacePaths);
  return {
    lsAddress,
    csrfToken: token,
    ...(appDataDir === undefined ? {} : { appDataDir: resolveAgyAppDataDir(appDataDir) }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(workspacePaths === undefined ? {} : { workspacePaths }),
  };
}

/** Env-only variant for mcp-proxy startup auto-registration. */
export function buildAgyRegisterParamsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AgyRegisterEndpointParams | undefined {
  return buildAgyRegisterParamsFromHook({}, env);
}

function readStdinBounded(stream: Readable, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve) => {
    let settled = false;
    let raw = '';
    let bytes = 0;
    const decoder = new StringDecoder('utf8');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      raw += decoder.end();
      stream.off('data', onData);
      stream.off('end', finish);
      stream.off('error', finish);
      stream.off('close', finish);
      resolve(raw);
    };
    const onData = (chunk: string | Buffer) => {
      if (settled) return;
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const remaining = MAX_HOOK_STDIN_BYTES - bytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      const accepted = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
      raw += decoder.write(accepted);
      bytes += accepted.length;
      if (accepted.length < buffer.length || bytes >= MAX_HOOK_STDIN_BYTES) finish();
    };
    const isTty = (stream as Readable & { readonly isTTY?: boolean }).isTTY === true;
    if (isTty || stream.readableEnded) {
      resolve(raw);
      return;
    }
    timer = setTimeout(finish, Math.max(0, timeoutMs));
    stream.on('data', onData);
    stream.once('end', finish);
    stream.once('error', finish);
    stream.once('close', finish);
  });
}

function writeEmptyObject(stdout: Writable): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, 250);
    try {
      stdout.write('{}\n', () => finish());
    } catch {
      finish();
    }
  });
}

function safeReason(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string' && /^(?:bridge|agy)\/[a-z0-9-]+$/.test(code)) return code;
  }
  return 'error';
}

/**
 * Always writes exactly `{}` + newline to stdout and resolves; never throws to
 * the hook runner. The returned status is for tests/CLI diagnostics only.
 */
export async function runAgyRegister(
  options: AgyRegisterRunOptions = {},
): Promise<AgyRegisterRunResult> {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stdin = options.stdin ?? process.stdin;
  const startedAt = Date.now();
  const overallTimeoutMs = Math.max(
    100,
    options.overallTimeoutMs ?? AGY_HOOK_OVERALL_TIMEOUT_MS,
  );
  const stdinTimeoutMs = Math.max(
    0,
    Math.min(options.stdinTimeoutMs ?? AGY_HOOK_STDIN_TIMEOUT_MS, overallTimeoutMs - 300),
  );
  let registered = false;
  let reason: string | undefined;
  try {
    const raw = await readStdinBounded(stdin, stdinTimeoutMs);
    const payload = buildAgyRegisterParamsFromHook(parseHookJson(raw), env);
    if (payload !== undefined) {
      const remaining = overallTimeoutMs - (Date.now() - startedAt) - 100;
      const pipeTimeoutMs = Math.max(
        1,
        Math.min(options.pipeTimeoutMs ?? AGY_HOOK_PIPE_TIMEOUT_MS, remaining),
      );
      const discoveryPath = options.discoveryPath ?? asNonEmptyString(env.DSH_AGY_BRIDGE_DISCOVERY);
      const client: AgyRegisterCaller = options.client ?? new BridgePipeClient(
        discoveryPath === undefined ? {} : { discoveryPath },
      );
      await client.call(AGY_REGISTER_METHOD, payload, pipeTimeoutMs);
      registered = true;
    } else {
      reason = 'not-configured';
    }
  } catch (error) {
    reason = safeReason(error);
  } finally {
    await writeEmptyObject(stdout);
  }
  return { registered, ...(reason === undefined ? {} : { reason }) };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  void runAgyRegister()
    .catch(() => undefined)
    .finally(() => {
      process.exit(0);
    });
}

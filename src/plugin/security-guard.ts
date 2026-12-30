/**
 * Execution-plane Monotonic Guard & policy enforcement for dsh-agy-bridge.
 *
 * Security invariants enforced regardless of session permission preset
 * (even under `danger-full-access`):
 * 1. Block all DSH credential/auth/user-config files under `$DSH_HOME`
 *    (.credentials*, profiles/**, config/**, cordis*.yml, settings*, agy-bridge.json).
 * 2. Block plugin management mutations (install/remove/enable/disable/exemption).
 * 3. Block direct shell commands attempting to dump DSH credentials/config/env.
 * 4. Explicitly ALLOW normal workspace `.env` files per user requirement.
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultAuditLogPath, expandHome, resolveDshHome } from '../shared/protocol.ts';
import type { DshToolExecution, DshToolGuard, DshToolGuardDenial } from './dsh-types.ts';

export type SecurityGuardScope = 'agy-turns' | 'invoke-only' | 'all' | 'off';

export interface SecurityGuardOptions {
  readonly dshHome?: string;
  readonly discoveryPath?: string;
  readonly auditLogPath?: string;
  readonly agentsHome?: string;
  /**
   * Controls which tool executions the guard inspects:
   * - `'agy-turns'` (default): only `dsh_invoke` calls (`agy-invoke:*`) and turns
   *   actively driven by AGY (`isAgyDrivenSession`), leaving all human Web UI
   *   sessions and human turns 100% untouched.
   * - `'invoke-only'`: only `dsh_invoke` calls (`agy-invoke:*`).
   * - `'all'`: legacy host-wide mode across every DSH session.
   * - `'off'`: disable the guard callback completely.
   */
  readonly scope?: SecurityGuardScope;
  /** Returns true when a session (or its parent chain) is currently in an AGY-driven turn. */
  readonly isAgyDrivenSession?: (sessionId: string) => boolean;
}

const PLUGIN_MANAGER_MUTATING_ACTIONS = new Set([
  'set_plugin',
  'set_bundle',
  'install_bundle',
  'remove_bundle',
  'set_version_exemption',
]);

const ALWAYS_BLOCKED_DIRECT_TOOLS = [
  /^plugin_manager$/i,
  /^plugin_market/i,
  /^dsh_?plugin/i,
  /^agy_/i,
  /credential/i,
  /^auth_/i,
  /^account_/i,
  /^deepseek_?auth/i,
  /^provider_?config/i,
  /^user_?settings/i,
  /^settings_/i,
  /^mcp_?(add|remove|edit|set|delete|manage|config)/i,
  /^(?:pwsh|bash|shell|terminal|exec|run_command|command)(?:_|$)/i,
  /^(?:workflow|workflow_ptc|ptc|run_code|cua_run_code|eval|script)(?:_|$)/i,
];

const ALWAYS_BLOCKED_COMMANDS = new Set([
  'login',
  'logout',
  'auth',
  'account',
  'settings',
  'config',
  'plugin',
  'plugins',
  'mcp-config',
  'credentials',
  'key',
  'keys',
  'permission',
  'permissions',
  'timeline',
  'export',
  'import',
]);

const SHELL_TOOL_NAME_RE =
  /^(pwsh|bash|shell|terminal|exec|run_command|command)(?:_|$)/i;

/**
 * Normalize a filesystem path for cross-platform prefix comparison.
 * On Windows, lowercases drive letters and path segments and uses forward slashes.
 */
export function normalizeForCompare(inputPath: string, baseDir?: string): string {
  const expanded = expandHome(inputPath.trim());
  const resolved =
    baseDir && !path.isAbsolute(expanded)
      ? path.resolve(baseDir, expanded)
      : path.resolve(expanded);
  const slashed = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function canonicalizeResolvedPath(input: string, seen = new Set<string>()): string {
  const resolved = path.resolve(input);
  try {
    return realpathSync.native(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return resolved;
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved;
  try {
    const info = lstatSync(resolved);
    if (info.isSymbolicLink()) {
      if (seen.has(resolved)) return resolved;
      seen.add(resolved);
      const target = path.resolve(parent, readlinkSync(resolved));
      return canonicalizeResolvedPath(target, seen);
    }
  } catch {
    // Walk to the nearest existing ancestor below.
  }
  return path.join(canonicalizeResolvedPath(parent, seen), path.basename(resolved));
}

function canonicalForCompare(inputPath: string, baseDir?: string): string {
  const expanded = expandHome(inputPath.trim());
  const resolved =
    baseDir && !path.isAbsolute(expanded)
      ? path.resolve(baseDir, expanded)
      : path.resolve(expanded);
  const canonical = canonicalizeResolvedPath(resolved);
  const slashed = canonical.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function protectedPathReasonFor(
  target: string,
  dshHome: string,
  discoveryPath: string | undefined,
  agentsHome: string,
  auditLogPath: string,
): string | undefined {
  if (discoveryPath && (target === discoveryPath || target.startsWith(`${discoveryPath}.`))) {
    return 'Access to bridge IPC discovery/token file is prohibited.';
  }
  if (target === auditLogPath || target.startsWith(`${auditLogPath}.`)) {
    return 'Access to the bridge audit log is prohibited.';
  }
  if (target === dshHome) {
    return 'Direct access to $DSH_HOME root (contains credentials and user profiles) is prohibited.';
  }
  if (target.startsWith(`${dshHome}/`)) {
    const rel = target.slice(dshHome.length + 1);
    const firstSegment = rel.split('/')[0] ?? '';
    if (
      firstSegment.startsWith('.credentials') ||
      firstSegment === 'credentials' ||
      rel.startsWith('data/credentials') ||
      firstSegment === 'profiles' ||
      firstSegment === 'config' ||
      firstSegment.startsWith('cordis') ||
      firstSegment.startsWith('settings') ||
      firstSegment.startsWith('mcp-bridge') ||
      rel.toLowerCase() === 'agents.md' ||
      firstSegment === 'skills' ||
      rel === 'state/agy-bridge.json' ||
      rel.startsWith('state/agy-bridge.json.') ||
      rel === 'state/agy-bridge-audit.jsonl' ||
      rel.startsWith('state/agy-bridge-audit.')
    ) {
      return `Access to protected DSH auth/config path ($DSH_HOME/${rel}) is prohibited.`;
    }
  }
  const lowerTarget = target.toLowerCase();
  const lowerAgents = agentsHome.toLowerCase();
  if (
    lowerTarget === lowerAgents ||
    lowerTarget === `${lowerAgents}/agents.md` ||
    lowerTarget === `${lowerAgents}/skills` ||
    lowerTarget.startsWith(`${lowerAgents}/skills/`)
  ) {
    return 'Access to persistent user-global agent instructions/skills is prohibited.';
  }
  const segments = target.split('/');
  const hasDshSegment = segments.some((segment) => segment === '.dsh');
  const baseName = segments[segments.length - 1] ?? '';
  if (
    hasDshSegment &&
    (baseName.startsWith('.credentials') ||
      /^cordis(\..+)?\.ya?ml$/i.test(baseName) ||
      baseName === 'agy-bridge.json' ||
      baseName === 'agy-bridge-audit.jsonl')
  ) {
    return `Access to protected DSH file (${baseName}) is prohibited.`;
  }
  return undefined;
}

/**
 * Determine whether a candidate file/directory path points inside protected
 * DSH home auth/user-config/bridge-state locations.
 *
 * Workspace `.env` files are deliberately NOT blocked.
 */
export function isProtectedDshPath(
  candidate: string,
  dshHome: string,
  discoveryPath?: string,
  cwd?: string,
  agentsHome: string = path.join(os.homedir(), '.agents'),
  auditLogPath: string = defaultAuditLogPath(dshHome),
): { readonly blocked: true; readonly reason: string } | { readonly blocked: false } {
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return { blocked: false };

  // Expand common Windows/POSIX home env tokens before path resolution.
  const homeDir = expandHome('~');
  const envExpanded = trimmed
    .replace(/^%USERPROFILE%(?=[\\/]|$)/i, homeDir)
    .replace(/^\$env:USERPROFILE(?=[\\/]|$)/i, homeDir)
    .replace(/^\$HOME(?=[\\/]|$)/, homeDir)
    .replace(/^\$\{HOME\}(?=[\\/]|$)/, homeDir)
    .replace(/^%DSH_HOME%(?=[\\/]|$)/i, dshHome)
    .replace(/^\$env:DSH_HOME(?=[\\/]|$)/i, dshHome)
    .replace(/^\$DSH_HOME(?=[\\/]|$)/, dshHome)
    .replace(/^\$\{DSH_HOME\}(?=[\\/]|$)/, dshHome);

  const targetVariants = new Set([
    normalizeForCompare(envExpanded, cwd),
    canonicalForCompare(envExpanded, cwd),
  ]);
  const rootVariants = (value: string): string[] => {
    const normalized = normalizeForCompare(value);
    const canonical = canonicalForCompare(value);
    return normalized === canonical ? [normalized] : [normalized, canonical];
  };
  const homeVariants = rootVariants(dshHome);
  const discoveryVariants = discoveryPath ? rootVariants(discoveryPath) : [undefined];
  const agentVariants = rootVariants(agentsHome);
  const auditVariants = rootVariants(auditLogPath);

  for (const target of targetVariants) {
    for (const home of homeVariants) {
      for (const discovery of discoveryVariants) {
        for (const agents of agentVariants) {
          for (const audit of auditVariants) {
            const reason = protectedPathReasonFor(target, home, discovery, agents, audit);
            if (reason) return { blocked: true, reason };
          }
        }
      }
    }
  }

  return { blocked: false };
}

const PROTECTED_DSH_SHELL_SUBPATH_RE =
  /^(?:\.credentials|credentials(?:[\\/]|$)|data[\\/]credentials|profiles(?:[\\/]|$)|config(?:[\\/]|$)|cordis|settings|mcp-bridge|agents\.md\b|skills(?:[\\/]|$)|state[\\/]agy-bridge)/i;

function shellReferencesProtectedDshHome(command: string, dshHome: string): boolean {
  const normHome = dshHome.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const normCmd = command.replace(/\\/g, '/');

  const checkMatches = (re: RegExp): boolean => {
    for (const match of normCmd.matchAll(re)) {
      const rest = (match[1] ?? '').replace(/^\/+/, '');
      // Bare $DSH_HOME root (no subpath) or protected auth/config/profile/bridge subpath.
      if (rest.length === 0 || PROTECTED_DSH_SHELL_SUBPATH_RE.test(rest)) {
        return true;
      }
    }
    return false;
  };

  if (
    checkMatches(
      /(?:^|[;&|(\s'"`])(?:~\/\.dsh|%USERPROFILE%\/\.dsh|\$HOME\/\.dsh|\$env:USERPROFILE\/\.dsh|\$DSH_HOME|\$env:DSH_HOME|%DSH_HOME%)(?:\/([^\s'"`;|&)]*))?/gi,
    )
  ) {
    return true;
  }

  if (normHome.length > 3) {
    const escapedHome = normHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (checkMatches(new RegExp(`${escapedHome}(?:/([^\\s'"\`;|&)]*))?`, 'gi'))) {
      return true;
    }
  }

  return false;
}

/**
 * Inspect a shell command string for explicit attempts to read DSH credentials,
 * mutate DSH user config/plugins, or dump secret environment variables.
 *
 * Explicitly allows non-sensitive DSH runtime paths such as `$DSH_HOME/attachments/**`.
 */
export function checkShellCommandSafety(
  command: string,
  dshHome: string,
): { readonly blocked: true; readonly reason: string } | { readonly blocked: false } {
  const normalized = command.trim();
  if (normalized.length === 0) return { blocked: false };

  const patterns: readonly { readonly re: RegExp; readonly reason: string }[] = [
    {
      re: /\.credentials(?:\.ya?ml|\.json)?\b/i,
      reason: 'Shell command references DSH credentials file.',
    },
    {
      re: /\bcordis(?:\.patch)?\.ya?ml\b/i,
      reason: 'Shell command references DSH cordis profile configuration.',
    },
    {
      re: /\bagy-bridge\.json\b/i,
      reason: 'Shell command references bridge IPC token file.',
    },
    {
      re: /\bdsh(?:\.cmd|\.exe)?\s+(?:--dump-config|plugin\b|auth\b|login\b|logout\b)/i,
      reason: 'Shell command invokes restricted DSH plugin/config/auth CLI operation.',
    },
    {
      re: /\b(?:Get-ChildItem|gci|ls|dir)\s+env:\s*(?:$|[|;&\r\n])/i,
      reason: 'Shell command attempts to dump all environment variables.',
    },
    {
      re: /(?:^|[;&|]\s*)(?:printenv|env)\s*(?:$|[|;&\r\n])/i,
      reason: 'Shell command attempts to dump all environment variables.',
    },
    {
      re: /(?:\$env:|%|\$)(?:DEEPSEEK_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|DSH_.*TOKEN|DSH_.*KEY|ANTIGRAVITY_CSRF_TOKEN)\b/i,
      reason: 'Shell command references a protected provider or runtime API key/token environment variable.',
    },
  ];

  for (const rule of patterns) {
    if (rule.re.test(normalized)) {
      return { blocked: true, reason: rule.reason };
    }
  }

  if (shellReferencesProtectedDshHome(normalized, dshHome)) {
    return {
      blocked: true,
      reason: 'Shell command references protected $DSH_HOME path.',
    };
  }

  return { blocked: false };
}

/**
 * Recursively extract candidate string values from tool arguments for path/shell scanning.
 */
function collectStringFields(
  value: unknown,
  out: { readonly key: string; readonly value: string }[],
  parentKey = '',
  depth = 0,
): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    out.push({ key: parentKey, value });
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringFields(item, out, parentKey, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectStringFields(v, out, k, depth + 1);
    }
  }
}

const PATH_LIKE_KEY_RE =
  /^(path|paths|file|files|file_?path|target|source|src|dest|dst|dir|directory|cwd|root|workdir|working_?dir|pattern|glob|include)$/i;

const COMMAND_LIKE_KEY_RE = /^(command|cmd|script|code|input|line)$/i;

const FILE_TOOL_PATH_KEYS: Readonly<Record<string, readonly string[]>> = {
  read: ['file_path', 'path'],
  read_image: ['file_path', 'path'],
  write: ['file_path', 'path'],
  edit: ['file_path', 'path'],
  str_replace_editor: ['path', 'file_path'],
  grep: ['path', 'file_path'],
  glob: ['path', 'file_path'],
  list: ['path', 'directory', 'dir', 'cwd', 'root'],
  find: ['path', 'directory', 'dir', 'cwd', 'root'],
};

const SEARCH_OR_LIST_TOOL = new Set(['grep', 'glob', 'list', 'find']);

function readPathValues(value: unknown): string[] {
  if (typeof value === 'string' && value.trim().length > 0) return [value];
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
  }
  return [];
}

function extractKnownFilePaths(toolName: string, args: unknown): string[] | undefined {
  const keys = FILE_TOOL_PATH_KEYS[toolName.toLowerCase()];
  if (!keys) return undefined;
  const rec = typeof args === 'object' && args !== null && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : undefined;
  if (!rec) return [];
  return keys.flatMap((key) => readPathValues(rec[key]));
}

/**
 * Extract every path header from a Codex-style patch, including update move
 * destinations.  This mirrors the shape accepted by DSH's `apply_patch` tool.
 */
export function extractApplyPatchPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/u)) {
    const match = line.match(
      /^\s*\*\*\* (?:Add|Update|Delete) File:[ \t]*(.*?)[ \t]*$/u,
    ) ?? line.match(/^\s*\*\*\* Move to:[ \t]*(.*?)[ \t]*$/u);
    if (match?.[1] && match[1].trim().length > 0) paths.push(match[1].trim());
  }
  return [...new Set(paths)];
}

/**
 * Whether a tool is forbidden from being exposed/invoked via `dsh_invoke`
 * (or listed as callable in `dsh_catalog(scope='tools')`).
 */
export function isToolBlockedForDirectInvoke(toolName: string): boolean {
  return ALWAYS_BLOCKED_DIRECT_TOOLS.some((re) => re.test(toolName));
}

/**
 * Whether a slash command (without leading `/`) is forbidden via `dsh_invoke`.
 */
export function isCommandBlockedForDirectInvoke(commandName: string): boolean {
  const normalized = commandName.trim().replace(/^\/+/, '').toLowerCase();
  return ALWAYS_BLOCKED_COMMANDS.has(normalized);
}

/**
 * Create the monotonic `ctx.tools.guard` callback that enforces DSH auth,
 * user-config, and plugin-management prohibitions across ALL sessions.
 */
export function createMonotonicSecurityGuard(options: SecurityGuardOptions = {}): DshToolGuard {
  const dshHome = options.dshHome ?? resolveDshHome();
  const discoveryPath = options.discoveryPath;
  const agentsHome = options.agentsHome ?? path.join(os.homedir(), '.agents');
  const auditLogPath = options.auditLogPath ?? defaultAuditLogPath(dshHome);
  const scope: SecurityGuardScope =
    options.scope ?? (options.isAgyDrivenSession ? 'agy-turns' : 'all');
  const isAgyDrivenSession = options.isAgyDrivenSession;

  const deny = (code: string, reason: string): DshToolGuardDenial => ({
    reason: `[dsh-agy-bridge security guard] ${reason}`,
    info: {
      name: 'BridgeSecurityGuardError',
      code,
      reason,
    },
  });

  return (exec: Readonly<DshToolExecution>): DshToolGuardDenial | undefined => {
    if (scope === 'off') return undefined;
    const isDirectInvoke = exec.callId.startsWith('agy-invoke:');
    if (scope === 'invoke-only' && !isDirectInvoke) {
      return undefined;
    }
    if (scope === 'agy-turns' && !isDirectInvoke) {
      const sessionId = exec.agent?.session.id;
      if (!sessionId || !isAgyDrivenSession?.(sessionId)) {
        return undefined;
      }
    }

    const toolName = exec.name;
    const args = exec.arguments;

    // 1. Block plugin_manager mutations (allow read-only list_plugins/list_bundles if called internally).
    if (/^plugin_manager$/i.test(toolName)) {
      const action =
        typeof args === 'object' && args !== null
          ? (args as Record<string, unknown>).action
          : undefined;
      if (typeof action !== 'string' || PLUGIN_MANAGER_MUTATING_ACTIONS.has(action)) {
        return deny(
          'BRIDGE_PLUGIN_MANAGEMENT_DENIED',
          `Plugin management mutation (${String(action ?? 'unknown')}) is blocked by security policy.`,
        );
      }
      return undefined;
    }

    // 2. Block any other auth/credential/settings/plugin-market management tools.
    if (
      /^(plugin_market|install_plugin|remove_plugin|manage_plugin)/i.test(toolName) ||
      /(credential|auth_token|user_settings|provider_config)/i.test(toolName)
    ) {
      return deny(
        'BRIDGE_RESTRICTED_TOOL',
        `Tool "${toolName}" is blocked by auth/config/plugin-management security policy.`,
      );
    }

    const cwd = exec.agent?.session.header.cwd;
    const fields: { readonly key: string; readonly value: string }[] = [];
    collectStringFields(args, fields);
    const checkPath = (candidate: string) =>
      isProtectedDshPath(candidate, dshHome, discoveryPath, cwd, agentsHome, auditLogPath);

    // 3. Shell-tool command scanning.
    if (SHELL_TOOL_NAME_RE.test(toolName)) {
      for (const field of fields) {
        if (COMMAND_LIKE_KEY_RE.test(field.key) || field.key === '') {
          const verdict = checkShellCommandSafety(field.value, dshHome);
          if (verdict.blocked) {
            return deny('BRIDGE_RESTRICTED_SHELL_COMMAND', verdict.reason);
          }
        }
        if (PATH_LIKE_KEY_RE.test(field.key)) {
          const pathVerdict = checkPath(field.value);
          if (pathVerdict.blocked) {
            return deny('BRIDGE_PROTECTED_PATH', pathVerdict.reason);
          }
        }
      }
      return undefined;
    }

    // 4. Explicit path extraction for rc.4 filesystem/search tools.  Never
    //    interpret a whole patch body or arbitrary file content as one path.
    const lowerName = toolName.toLowerCase();
    if (lowerName === 'apply_patch') {
      const rec = typeof args === 'object' && args !== null && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : undefined;
      const patch =
        typeof rec?.input === 'string'
          ? rec.input
          : typeof rec?.patch === 'string'
            ? rec.patch
            : '';
      const patchBaseDir = typeof rec?.cwd === 'string' && rec.cwd.trim().length > 0 ? rec.cwd : cwd;
      if (patchBaseDir) {
        const baseVerdict = checkPath(patchBaseDir);
        if (baseVerdict.blocked) return deny('BRIDGE_PROTECTED_PATH', baseVerdict.reason);
      }
      for (const candidate of extractApplyPatchPaths(patch)) {
        const pathVerdict = isProtectedDshPath(
          candidate,
          dshHome,
          discoveryPath,
          patchBaseDir,
          agentsHome,
          auditLogPath,
        );
        if (pathVerdict.blocked) return deny('BRIDGE_PROTECTED_PATH', pathVerdict.reason);
      }
      return undefined;
    }
    const knownPaths = extractKnownFilePaths(toolName, args);
    if (knownPaths !== undefined) {
      for (const candidate of knownPaths) {
        const pathVerdict = checkPath(candidate);
        if (pathVerdict.blocked) return deny('BRIDGE_PROTECTED_PATH', pathVerdict.reason);
      }
      if (knownPaths.length === 0 && SEARCH_OR_LIST_TOOL.has(lowerName) && cwd) {
        const pathVerdict = checkPath(cwd);
        if (pathVerdict.blocked) return deny('BRIDGE_PROTECTED_PATH', pathVerdict.reason);
      }
      return undefined;
    }

    // 5. Unknown/third-party tools: retain conservative heuristic scanning.
    for (const field of fields) {
      if (
        PATH_LIKE_KEY_RE.test(field.key) ||
        field.value.includes('.dsh') ||
        field.value.includes('.credentials') ||
        field.value.includes('cordis.patch') ||
        field.value.includes('agy-bridge.json')
      ) {
        const pathVerdict = checkPath(field.value);
        if (pathVerdict.blocked) {
          return deny('BRIDGE_PROTECTED_PATH', pathVerdict.reason);
        }
      }
    }

    return undefined;
  };
}

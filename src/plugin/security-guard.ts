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

import path from 'node:path';
import { expandHome, resolveDshHome } from '../shared/protocol.ts';
import type { DshToolExecution, DshToolGuard, DshToolGuardDenial } from './dsh-types.ts';

export interface SecurityGuardOptions {
  readonly dshHome?: string;
  readonly discoveryPath?: string;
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
  /credential/i,
  /^auth_/i,
  /^account_/i,
  /^deepseek_?auth/i,
  /^provider_?config/i,
  /^user_?settings/i,
  /^settings_/i,
  /^mcp_?(add|remove|edit|set|delete|manage|config)/i,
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

  const normTarget = normalizeForCompare(envExpanded, cwd);
  const normHome = normalizeForCompare(dshHome);

  if (discoveryPath) {
    const normDiscovery = normalizeForCompare(discoveryPath);
    if (normTarget === normDiscovery || normTarget.startsWith(`${normDiscovery}.`)) {
      return {
        blocked: true,
        reason: 'Access to bridge IPC discovery/token file is prohibited.',
      };
    }
  }

  // Exact match on DSH home root itself (e.g. listing/searching entire ~/.dsh).
  if (normTarget === normHome) {
    return {
      blocked: true,
      reason: 'Direct access to $DSH_HOME root (contains credentials and user profiles) is prohibited.',
    };
  }

  if (normTarget.startsWith(`${normHome}/`)) {
    const rel = normTarget.slice(normHome.length + 1);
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
      rel === 'state/agy-bridge.json' ||
      rel.startsWith('state/agy-bridge.json.')
    ) {
      return {
        blocked: true,
        reason: `Access to protected DSH auth/config path ($DSH_HOME/${rel}) is prohibited.`,
      };
    }
  }

  // Also guard literal filenames `.credentials.yaml` / `cordis.patch.yml` anywhere inside a `.dsh` path segment.
  const segments = normTarget.split('/');
  const hasDshSegment = segments.some((s) => s === '.dsh');
  const baseName = segments[segments.length - 1] ?? '';
  if (
    hasDshSegment &&
    (baseName.startsWith('.credentials') ||
      /^cordis(\..+)?\.ya?ml$/i.test(baseName) ||
      baseName === 'agy-bridge.json')
  ) {
    return {
      blocked: true,
      reason: `Access to protected DSH file (${baseName}) is prohibited.`,
    };
  }

  return { blocked: false };
}

/**
 * Inspect a shell command string for explicit attempts to read DSH credentials,
 * mutate DSH user config/plugins, or dump secret environment variables.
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
      re: /(?:^|[;&|(\s])(?:~[\\/]\.dsh|%USERPROFILE%[\\/]\.dsh|\$HOME[\\/]\.dsh|\$env:USERPROFILE[\\/]\.dsh|\$DSH_HOME|\$env:DSH_HOME|%DSH_HOME%)(?:[\\/]|$|\s|['"])/i,
      reason: 'Shell command references protected $DSH_HOME directory.',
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

  // Also check literal absolute DSH home path if present in the command.
  const normHome = dshHome.replace(/\\/g, '/').toLowerCase();
  const normCmd = normalized.replace(/\\/g, '/').toLowerCase();
  if (normHome.length > 3 && normCmd.includes(normHome)) {
    return {
      blocked: true,
      reason: 'Shell command references absolute $DSH_HOME path.',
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

  const deny = (code: string, reason: string): DshToolGuardDenial => ({
    reason: `[dsh-agy-bridge security guard] ${reason}`,
    info: {
      name: 'BridgeSecurityGuardError',
      code,
      reason,
    },
  });

  return (exec: Readonly<DshToolExecution>): DshToolGuardDenial | undefined => {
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
          const pathVerdict = isProtectedDshPath(field.value, dshHome, discoveryPath, cwd);
          if (pathVerdict.blocked) {
            return deny('BRIDGE_PROTECTED_PATH', pathVerdict.reason);
          }
        }
      }
      return undefined;
    }

    // 4. General file/search/other tool path inspection (workspace .env is allowed!).
    for (const field of fields) {
      if (
        PATH_LIKE_KEY_RE.test(field.key) ||
        field.value.includes('.dsh') ||
        field.value.includes('.credentials') ||
        field.value.includes('cordis.patch') ||
        field.value.includes('agy-bridge.json')
      ) {
        const pathVerdict = isProtectedDshPath(field.value, dshHome, discoveryPath, cwd);
        if (pathVerdict.blocked) {
          return deny('BRIDGE_PROTECTED_PATH', pathVerdict.reason);
        }
      }
    }

    return undefined;
  };
}

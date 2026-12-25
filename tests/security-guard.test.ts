import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  checkShellCommandSafety,
  createMonotonicSecurityGuard,
  isCommandBlockedForDirectInvoke,
  isProtectedDshPath,
  isToolBlockedForDirectInvoke,
} from '../src/plugin/security-guard.ts';
import type { DshAgent, DshToolExecution } from '../src/plugin/dsh-types.ts';

const FAKE_DSH_HOME = path.resolve('C:/Users/tester/.dsh');
const FAKE_DISCOVERY = path.join(FAKE_DSH_HOME, 'state', 'agy-bridge.json');
const WORKSPACE_CWD = path.resolve('D:/coding/my-app');

function makeExec(name: string, args: unknown): DshToolExecution {
  const fakeAgent = {
    id: 'ses_1',
    session: {
      id: 'ses_1',
      seq: 0,
      header: { version: 4, id: 'ses_1', createdAt: 0, cwd: WORKSPACE_CWD, isSeeded: false },
      readEvents: async () => [],
      append: () => {
        throw new Error('not used');
      },
    },
  } as unknown as DshAgent;
  return {
    callId: 'call_1',
    name,
    arguments: args,
    agent: fakeAgent,
  };
}

test('Monotonic Guard blocks all DSH credentials, cordis profiles, config, and bridge token files', () => {
  const guard = createMonotonicSecurityGuard({
    dshHome: FAKE_DSH_HOME,
    discoveryPath: FAKE_DISCOVERY,
  });

  const forbiddenPaths = [
    path.join(FAKE_DSH_HOME, '.credentials.yaml'),
    path.join(FAKE_DSH_HOME, '.credentials.json'),
    path.join(FAKE_DSH_HOME, 'profiles', 'web', 'cordis.patch.yml'),
    path.join(FAKE_DSH_HOME, 'config', 'settings.yaml'),
    path.join(FAKE_DSH_HOME, 'data', 'credentials', 'oauth.json'),
    FAKE_DISCOVERY,
    FAKE_DSH_HOME,
    '$DSH_HOME/.credentials.yaml',
    '%DSH_HOME%\\profiles\\web\\cordis.patch.yml',
  ];

  for (const target of forbiddenPaths) {
    const denial = guard(makeExec('read_file', { path: target }));
    assert.ok(denial !== undefined, `Expected read_file("${target}") to be denied`);
  }
});

test('Monotonic Guard EXPLICITLY ALLOWS workspace .env and normal workspace files', () => {
  const guard = createMonotonicSecurityGuard({
    dshHome: FAKE_DSH_HOME,
    discoveryPath: FAKE_DISCOVERY,
  });

  const allowedPaths = [
    path.join(WORKSPACE_CWD, '.env'),
    path.join(WORKSPACE_CWD, '.env.local'),
    '.env',
    'src/index.ts',
  ];

  for (const target of allowedPaths) {
    const verdict = isProtectedDshPath(target, FAKE_DSH_HOME, FAKE_DISCOVERY, WORKSPACE_CWD);
    assert.equal(verdict.blocked, false, `Workspace path "${target}" must NOT be blocked`);
    const denial = guard(makeExec('read_file', { path: target }));
    assert.equal(denial, undefined, `read_file("${target}") must be allowed`);
  }

  assert.equal(guard(makeExec('pwsh', { command: 'Get-Content .env' })), undefined);
  assert.equal(guard(makeExec('pwsh', { command: 'npm test' })), undefined);
});

test('Monotonic Guard blocks plugin_manager mutations even in YOLO mode', () => {
  const guard = createMonotonicSecurityGuard({ dshHome: FAKE_DSH_HOME });

  for (const action of ['install_bundle', 'remove_bundle', 'set_plugin', 'set_bundle', 'set_version_exemption']) {
    const denial = guard(makeExec('plugin_manager', { action, target: 'evil-pkg' }));
    assert.ok(denial !== undefined, `plugin_manager(${action}) must be denied`);
  }

  // Read-only listing inside plugin_manager is allowed by guard, though direct dsh_invoke blocks plugin_manager completely.
  assert.equal(guard(makeExec('plugin_manager', { action: 'list_plugins' })), undefined);
  assert.equal(isToolBlockedForDirectInvoke('plugin_manager'), true);
  assert.equal(isToolBlockedForDirectInvoke('read_file'), false);
  assert.equal(isToolBlockedForDirectInvoke('mcp__github__list_issues'), false);
});

test('Shell command guard blocks credential/config/plugin/env exfiltration commands', () => {
  const guard = createMonotonicSecurityGuard({ dshHome: FAKE_DSH_HOME });

  const dangerousCommands = [
    'Get-Content ~/.dsh/.credentials.yaml',
    'cat $HOME/.dsh/profiles/web/cordis.patch.yml',
    'dsh --dump-config',
    'dsh plugin --profile web add malicious-pkg',
    'Get-ChildItem Env:',
    'printenv',
    'echo $env:DEEPSEEK_API_KEY',
    `type "${path.join(FAKE_DSH_HOME, 'state', 'agy-bridge.json')}"`,
  ];

  for (const cmd of dangerousCommands) {
    const verdict = checkShellCommandSafety(cmd, FAKE_DSH_HOME);
    assert.equal(verdict.blocked, true, `Expected shell command to be blocked: ${cmd}`);
    const denial = guard(makeExec('pwsh', { command: cmd }));
    assert.ok(denial !== undefined, `Guard must deny pwsh("${cmd}")`);
  }
});

test('Direct slash command denylist blocks auth/config/plugin commands while allowing session commands', () => {
  assert.equal(isCommandBlockedForDirectInvoke('/login'), true);
  assert.equal(isCommandBlockedForDirectInvoke('/plugin'), true);
  assert.equal(isCommandBlockedForDirectInvoke('settings'), true);
  assert.equal(isCommandBlockedForDirectInvoke('/compact'), false);
  assert.equal(isCommandBlockedForDirectInvoke('/plan'), false);
  assert.equal(isCommandBlockedForDirectInvoke('/goal'), false);
});

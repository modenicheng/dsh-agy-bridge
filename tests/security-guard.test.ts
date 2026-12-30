import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkShellCommandSafety,
  createMonotonicSecurityGuard,
  extractApplyPatchPaths,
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

  // Non-sensitive runtime paths under $DSH_HOME (such as user-uploaded attachments) MUST be allowed.
  assert.equal(
    checkShellCommandSafety(
      `python -c "open(r'${FAKE_DSH_HOME}\\attachments\\v1\\files\\cd\\exam.pdf')"`,
      FAKE_DSH_HOME,
    ).blocked,
    false,
    '$DSH_HOME/attachments must be allowed for user-uploaded PDF/image inspection',
  );
});

test('Direct slash command denylist blocks auth/config/plugin commands while allowing session commands', () => {
  assert.equal(isCommandBlockedForDirectInvoke('/login'), true);
  assert.equal(isCommandBlockedForDirectInvoke('/plugin'), true);
  assert.equal(isCommandBlockedForDirectInvoke('settings'), true);
  assert.equal(isCommandBlockedForDirectInvoke('/compact'), false);
  assert.equal(isCommandBlockedForDirectInvoke('/plan'), false);
  assert.equal(isCommandBlockedForDirectInvoke('/goal'), false);
});

test('rc.4 file tool shapes, apply_patch operations and persistent instruction paths are blocked', () => {
  const agentsHome = path.resolve('C:/Users/tester/.agents');
  const guard = createMonotonicSecurityGuard({
    dshHome: FAKE_DSH_HOME,
    discoveryPath: FAKE_DISCOVERY,
    agentsHome,
  });
  const protectedPaths = [
    path.join(FAKE_DSH_HOME, '.credentials.yaml'),
    path.join(FAKE_DSH_HOME, 'config', 'settings.yaml'),
    path.join(FAKE_DSH_HOME, 'AGENTS.md'),
    path.join(FAKE_DSH_HOME, 'skills', 'evil', 'SKILL.md'),
    path.join(FAKE_DSH_HOME, 'state', 'agy-bridge-audit.jsonl'),
    path.join(agentsHome, 'AGENTS.md'),
    path.join(agentsHome, 'skills', 'evil', 'SKILL.md'),
  ];
  for (const target of protectedPaths) {
    assert.ok(guard(makeExec('read', { file_path: target })) !== undefined, `read(${target}) must be blocked`);
    assert.ok(guard(makeExec('edit', { file_path: target, old_string: 'a', new_string: 'b' })) !== undefined);
    assert.ok(guard(makeExec('write', { file_path: target, content: 'x' })) !== undefined);
  }
  assert.ok(guard(makeExec('grep', { pattern: 'secret', path: path.join(FAKE_DSH_HOME, 'config') })) !== undefined);
  assert.ok(guard(makeExec('glob', { pattern: '**/*', path: path.join(FAKE_DSH_HOME, 'skills') })) !== undefined);

  const profilePatch = [
    '*** Begin Patch',
    '*** Update File: C:\\Users\\tester\\.dsh\\profiles\\web\\cordis.patch.yml',
    '@@',
    '-old: true',
    '+old: false',
    '*** End Patch',
  ].join('\n');
  assert.ok(guard(makeExec('apply_patch', { input: profilePatch })) !== undefined);
  const movedPatch = [
    '*** Begin Patch',
    '*** Update File: D:\\coding\\my-app\\inside.txt',
    '*** Move to: C:\\Users\\tester\\.dsh\\config\\settings.yaml',
    '@@',
    '-x',
    '+y',
    '*** End Patch',
  ].join('\n');
  assert.deepEqual(extractApplyPatchPaths(movedPatch), [
    'D:\\coding\\my-app\\inside.txt',
    'C:\\Users\\tester\\.dsh\\config\\settings.yaml',
  ]);
  assert.ok(guard(makeExec('apply_patch', { input: movedPatch })) !== undefined);
  assert.ok(guard(makeExec('apply_patch', { patch: movedPatch })) !== undefined);

  // Prefix safety: ~/.agents/skills-other is NOT inside ~/.agents/skills.
  const otherAgentsPath = path.join(agentsHome, 'skills-other', 'note.md');
  assert.equal(isProtectedDshPath(otherAgentsPath, FAKE_DSH_HOME, FAKE_DISCOVERY, undefined, agentsHome).blocked, false);

  assert.equal(isToolBlockedForDirectInvoke('pwsh'), true);
  assert.equal(isToolBlockedForDirectInvoke('workflow'), true);
  assert.equal(isToolBlockedForDirectInvoke('run_code'), true);
  assert.equal(isCommandBlockedForDirectInvoke('permission'), true);
  assert.equal(isCommandBlockedForDirectInvoke('timeline'), true);
  assert.equal(isCommandBlockedForDirectInvoke('export'), true);
});

test('guard realpath-normalizes Junction/symlink paths through the nearest existing ancestor', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-guard-link-'));
  try {
    const home = path.join(root, 'home', '.dsh');
    const protectedDir = path.join(home, 'config');
    const workspace = path.join(root, 'workspace');
    mkdirSync(protectedDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(protectedDir, 'settings.yaml'), 'secret: true\n', 'utf8');
    const linkPath = path.join(workspace, 'linked-config');
    try {
      symlinkSync(protectedDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') {
        t.skip(`Current OS sandbox forbids creating directory junctions/symlinks (${code})`);
        return;
      }
      throw error;
    }
    const throughLink = path.join(linkPath, 'settings.yaml');
    const verdict = isProtectedDshPath(throughLink, home, undefined, workspace);
    assert.equal(verdict.blocked, true, 'a workspace junction to $DSH_HOME/config must be blocked');
    const guard = createMonotonicSecurityGuard({ dshHome: home });
    const exec = makeExec('read', { file_path: throughLink });
    assert.ok(guard(exec) !== undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scoped security guard leaves untouched human DSH sessions completely unaffected', () => {
  const activeAgySessions = new Set<string>(['ses_agy']);
  const guard = createMonotonicSecurityGuard({
    dshHome: FAKE_DSH_HOME,
    discoveryPath: FAKE_DISCOVERY,
    scope: 'agy-turns',
    isAgyDrivenSession: (sid) => activeAgySessions.has(sid),
  });

  // Untouched human Web UI session (ses_1) MUST NOT be intercepted at all.
  const humanDshHomeExec = makeExec('pwsh', { command: `Get-ChildItem ${FAKE_DSH_HOME}` });
  assert.equal(guard(humanDshHomeExec), undefined, 'human session must remain untouched');
  const humanPluginExec = makeExec('plugin_manager', { action: 'install_bundle', specifier: 'foo' });
  assert.equal(guard(humanPluginExec), undefined, 'human plugin_manager must remain untouched');

  // Direct bridge invoke (agy-invoke:*) MUST still be guarded even on a human session.
  const invokeExec: DshToolExecution = {
    ...makeExec('read', { file_path: path.join(FAKE_DSH_HOME, '.credentials.yaml') }),
    callId: 'agy-invoke:test-1',
  };
  assert.ok(guard(invokeExec) !== undefined, 'agy-invoke must still be guarded');

  // Active AGY-driven turn (ses_agy) MUST still be guarded.
  const agyExec: DshToolExecution = {
    ...makeExec('read', { file_path: path.join(FAKE_DSH_HOME, '.credentials.yaml') }),
    agent: {
      ...makeExec('read', {}).agent!,
      id: 'ses_agy',
      session: { ...makeExec('read', {}).agent!.session, id: 'ses_agy' },
    },
  };
  assert.ok(guard(agyExec) !== undefined, 'AGY-driven turn must be guarded');

  // invoke-only mode never intercepts normal agent turns at all.
  const invokeOnlyGuard = createMonotonicSecurityGuard({
    dshHome: FAKE_DSH_HOME,
    discoveryPath: FAKE_DISCOVERY,
    scope: 'invoke-only',
  });
  assert.equal(invokeOnlyGuard(agyExec), undefined);
  assert.ok(invokeOnlyGuard(invokeExec) !== undefined);
  assert.equal(isToolBlockedForDirectInvoke('agy_conversation_create'), true);
});

test('DSH 0.4 file tools (str_replace_editor, read_image) block protected paths and allow workspace files', () => {
  const guard = createMonotonicSecurityGuard({
    dshHome: FAKE_DSH_HOME,
    discoveryPath: FAKE_DISCOVERY,
  });
  const credFile = path.join(FAKE_DSH_HOME, '.credentials.yaml');
  const workspaceFile = path.join(WORKSPACE_CWD, 'diagram.png');
  const workspaceCode = path.join(WORKSPACE_CWD, 'src', 'index.ts');

  assert.ok(guard(makeExec('str_replace_editor', { path: credFile, command: 'view' })) !== undefined);
  assert.ok(guard(makeExec('read_image', { file_path: credFile })) !== undefined);
  assert.ok(guard(makeExec('read_image', { path: path.join(FAKE_DSH_HOME, 'config', 'app.png') })) !== undefined);

  assert.equal(guard(makeExec('str_replace_editor', { path: workspaceCode, command: 'view' })), undefined);
  assert.equal(guard(makeExec('read_image', { file_path: workspaceFile })), undefined);
});

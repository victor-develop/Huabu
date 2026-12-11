// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  SHIM_MARKER,
  buildShim,
  install,
  resolveLayout,
  shellQuote,
  uninstall,
} from './install-claude-skill.mjs';

function sandbox(t, { built = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "huabu-claude it's-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const layout = resolveLayout({ repoRoot, env: {}, home });
  mkdirSync(layout.skillSource, { recursive: true });
  writeFileSync(
    join(layout.skillSource, 'SKILL.md'),
    '---\nname: huabu\n---\n',
  );
  if (built) {
    for (const entry of [layout.bridgeEntry, layout.rfsEntry]) {
      mkdirSync(dirname(entry), { recursive: true });
      writeFileSync(
        entry,
        'console.log(JSON.stringify(process.argv.slice(2)));',
      );
    }
  }
  return { root, home, layout };
}

const quiet = () => {};
const noBuild = () => {
  throw new Error('build must not run');
};

test('resolveLayout honours the bridge home and Claude dir overrides', () => {
  const layout = resolveLayout({
    repoRoot: '/repo',
    home: '/home/u',
    env: {
      HUABU_CLAUDE_BRIDGE_HOME: '/custom/bridge',
      CLAUDE_CONFIG_DIR: '/custom/claude',
    },
  });
  assert.equal(layout.shimPath, '/custom/bridge/bin/huabu-claude-bridge');
  assert.equal(layout.skillLink, '/custom/claude/skills/huabu');
  assert.equal(
    resolveLayout({ repoRoot: '/repo', home: '/home/u', env: {} }).shimPath,
    '/home/u/.huabu/claude-bridge/bin/huabu-claude-bridge',
  );
});

test('shellQuote escapes single quotes and rejects newlines', () => {
  assert.equal(shellQuote("/a b/it's"), `'/a b/it'\\''s'`);
  assert.throws(() => shellQuote('/a\nb'));
  assert.throws(() => buildShim('node', '/abs/cli.js'), /absolute/);
});

test('install writes an executable shim and links the skill', (t) => {
  const { layout } = sandbox(t);
  install({ layout, build: noBuild, log: quiet });

  assert.equal(statSync(layout.shimPath).mode & 0o777, 0o755);
  assert.match(readFileSync(layout.shimPath, 'utf8'), /^#!\/bin\/sh\n/);
  assert.ok(lstatSync(layout.skillLink).isSymbolicLink());
  assert.equal(readlinkSync(layout.skillLink), layout.skillSource);

  // The repo path contains a space and a quote: the shim must survive both.
  const run = spawnSync(layout.shimPath, ['status', 'a b', '$HOME'], {
    encoding: 'utf8',
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0);
  assert.deepEqual(JSON.parse(run.stdout), ['status', 'a b', '$HOME']);

  // Idempotent.
  install({ layout, build: noBuild, log: quiet });
  assert.equal(readlinkSync(layout.skillLink), layout.skillSource);
});

test('install builds only the missing artifacts', (t) => {
  const { layout } = sandbox(t, { built: false });
  const built = [];
  install({
    layout,
    log: quiet,
    build: (filter) => {
      built.push(filter);
      const entry =
        filter === '@huabu/claude-bridge'
          ? layout.bridgeEntry
          : layout.rfsEntry;
      mkdirSync(dirname(entry), { recursive: true });
      writeFileSync(entry, '');
    },
  });
  assert.deepEqual(built, ['@huabu/claude-bridge', '@huabu/client-runtime']);
  assert.throws(() => {
    rmSync(layout.rfsEntry);
    install({ layout, log: quiet, build: () => {} });
  }, /did not produce/);
});

test('install refuses to replace a real skill directory', (t) => {
  const { layout } = sandbox(t);
  mkdirSync(layout.skillLink, { recursive: true });
  writeFileSync(join(layout.skillLink, 'SKILL.md'), 'mine');
  assert.throws(
    () => install({ layout, build: noBuild, log: quiet }),
    /not a symlink/,
  );
  assert.equal(
    readFileSync(join(layout.skillLink, 'SKILL.md'), 'utf8'),
    'mine',
  );
  assert.equal(existsSync(layout.shimPath), false);
});

test('install refuses to overwrite a foreign shim', (t) => {
  const { layout } = sandbox(t);
  mkdirSync(layout.binDir, { recursive: true });
  writeFileSync(layout.shimPath, '#!/bin/sh\necho mine\n');
  assert.throws(
    () => install({ layout, build: noBuild, log: quiet }),
    /not created by this installer/,
  );
});

test('install repoints a symlink left by another checkout', (t) => {
  const { root, layout } = sandbox(t);
  const other = join(
    root,
    'old-checkout',
    'integrations',
    'claude-desktop',
    'skills',
    'huabu',
  );
  mkdirSync(other, { recursive: true });
  mkdirSync(layout.skillsDir, { recursive: true });
  symlinkSync(other, layout.skillLink, 'dir');
  install({ layout, build: noBuild, log: quiet });
  assert.equal(readlinkSync(layout.skillLink), layout.skillSource);
});

test('install keeps a symlink to an unrelated skill unless forced', (t) => {
  const { root, layout } = sandbox(t);
  const other = join(root, 'someone-elses-skill');
  mkdirSync(other);
  mkdirSync(layout.skillsDir, { recursive: true });
  symlinkSync(other, layout.skillLink, 'dir');
  let built = false;
  assert.throws(
    () =>
      install({
        layout,
        build: () => {
          built = true;
        },
        log: quiet,
      }),
    /not a Huabu skill/,
  );
  assert.equal(built, false);
  assert.equal(readlinkSync(layout.skillLink), other);
  install({ layout, build: noBuild, log: quiet, force: true });
  assert.equal(readlinkSync(layout.skillLink), layout.skillSource);
});

test('uninstall removes only what the installer created', (t) => {
  const { root, layout } = sandbox(t);
  install({ layout, build: noBuild, log: quiet });
  const binding = join(layout.bridgeHome, 'threads', 't.json');
  mkdirSync(dirname(binding), { recursive: true });
  writeFileSync(binding, '{}');

  uninstall({ layout, log: quiet });
  assert.equal(existsSync(layout.shimPath), false);
  assert.equal(
    lstatSync(layout.skillLink, { throwIfNoEntry: false }),
    undefined,
  );
  assert.ok(existsSync(binding));
  assert.ok(existsSync(join(layout.skillSource, 'SKILL.md')));

  const other = join(root, 'other-skill');
  mkdirSync(other);
  symlinkSync(other, layout.skillLink, 'dir');
  mkdirSync(layout.binDir, { recursive: true });
  writeFileSync(layout.shimPath, '#!/bin/sh\necho mine\n');
  uninstall({ layout, log: quiet });
  assert.equal(readlinkSync(layout.skillLink), other);
  assert.ok(!readFileSync(layout.shimPath, 'utf8').includes(SHIM_MARKER));
});

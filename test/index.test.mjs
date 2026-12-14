import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const pluginPath = join(root, 'src/index.mjs');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

const PLUGIN_NAME = 'oxlint-no-unsafe-queue-ack';
const RULE_NAME = 'no-unsafe-queue-ack';
const DIAGNOSTIC_CODE = `${PLUGIN_NAME}(${RULE_NAME})`;

function lint(code, filename = 'fixture.ts') {
  const dir = mkdtempSync(join(tmpdir(), `${PLUGIN_NAME}-`));
  try {
    const configPath = join(dir, '.oxlintrc.json');
    const filePath = join(dir, filename);
    writeFileSync(
      configPath,
      JSON.stringify({
        categories: { correctness: 'off' },
        jsPlugins: [pluginPath],
        rules: {
          [`${PLUGIN_NAME}/${RULE_NAME}`]: 'error',
        },
      }),
    );
    writeFileSync(filePath, code);
    const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', filePath], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.ok(
      result.status === 0 || result.status === 1,
      `Unexpected exit code ${result.status}: ${result.stderr || result.stdout}`,
    );
    const parsed = JSON.parse(result.stdout);
    return parsed.diagnostics.filter((d) => d.code === DIAGNOSTIC_CODE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('exports plugin metadata and standalone rule', () => {
  assert.equal(plugin.meta.name, PLUGIN_NAME);
  assert.equal(plugin.rules[RULE_NAME], rule);
  assert.equal(typeof rule.create, 'function');
});

test('flags unconditional ack in finally around awaited work', () => {
  const cases = [
    'async function consume(m) { try { await work(m); } finally { m.ack(); } }',
    'async function run(q) { try { await save(); } finally { q.ackAll(); } }',
    'async function consume(m) { try { await work(m); } finally { m["ack"](); } }',
    String.raw`async function consume(m) { try { await work(m); } finally { m['a\u0063k'](); } }`,
  ];

  for (const code of cases) {
    const diagnostics = lint(code);
    assert.equal(diagnostics.length, 1, `Expected 1 diagnostic for: ${code}`);
    assert.match(diagnostics[0].message, /finally block acknowledges even when work rejects/u);
  }
});

test('flags reachable retry and ack on the same message or batch', () => {
  const cases = [
    'function consume(m) { const msg = m; msg.retry(); m.ack(); }',
    'function consume(m) { m.ack(); m.retry(); }',
    'function consume(m, failed) { if (failed) { m.retry(); } m.ack(); }',
    'function consume(batch) { batch.retryAll(); batch.ackAll(); }',
  ];

  for (const code of cases) {
    const diagnostics = lint(code);
    assert.equal(diagnostics.length, 1, `Expected 1 diagnostic for: ${code}`);
    assert.match(diagnostics[0].message, /Both retry and acknowledgment are reachable/u);
  }
});

test('flags ack before an immediately following awaited write', () => {
  const cases = [
    'async function batch(b) { b.ackAll(); await db.batch(ops); }',
    'async function handle(m) { m.ack(); await kv.put(key, value); }',
    'async function handle(m) { m.ack(); await stmt.run(); }',
    'async function handle(m) { m.ack(); await queue.send(payload); }',
    'async function handle(m) { m.ack(); await stream.write(chunk); }',
    'async function handle(m) { m.ack(); const res = await tx.commit(); return res; }',
  ];

  for (const code of cases) {
    const diagnostics = lint(code);
    assert.equal(diagnostics.length, 1, `Expected 1 diagnostic for: ${code}`);
    assert.match(diagnostics[0].message, /acknowledged before an awaited write/u);
  }
});

test('allows single-disposition paths, guarded finally blocks, and writes before ack', () => {
  const passingCases = [
    [
      'ack in try, retry in catch',
      'async function consume(m) { try { await work(m); m.ack(); } catch { m.retry(); } }',
    ],
    [
      'early return after retry',
      'function consume(m, bad) { if (bad) { m.retry(); return; } m.ack(); }',
    ],
    [
      'mutually exclusive if/else',
      'function consume(m, bad) { if (bad) m.retry(); else m.ack(); }',
    ],
    [
      'mutually exclusive immutable boolean guards',
      'function consume(m, ok) { if (ok) m.ack(); if (!ok) m.retry(); }',
    ],
    [
      'mutually exclusive immutable literal discriminants',
      'function consume(m, state) { if (state === "done") m.ack(); if (state === "retry") m.retry(); }',
    ],
    [
      'distinct messages in the same handler',
      'function consume(m, n) { m.retry(); n.ack(); }',
    ],
    [
      'conditionally guarded ack inside finally',
      'async function run(m) { let saved = false; try { await commit(); saved = true; } finally { if (saved) m.ack(); } }',
    ],
    [
      'commit write before ack',
      'async function batch(b) { await db.batch(ops); b.ackAll(); }',
    ],
    [
      'non-queue ack method accepting arguments',
      'async function run(m) { try { await work(); } finally { m.ack(receipt); } }',
    ],
  ];

  for (const [label, code] of passingCases) {
    const diagnostics = lint(code);
    assert.deepEqual(diagnostics, [], `Expected 0 diagnostics for: ${label}`);
  }
});

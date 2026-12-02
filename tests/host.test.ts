import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import entry from '../src/host.ts';
import { hostContract } from '../src/contract.ts';

function sessionIdAt(timestamp: number): string {
  const entropy = randomUUID().replaceAll('-', '');
  const compact = timestamp.toString(16).padStart(12, '0') + entropy.slice(12);
  const versioned = compact.slice(0, 12) + '7' + compact.slice(13);
  return [
    versioned.slice(0, 8),
    versioned.slice(8, 12),
    versioned.slice(12, 16),
    versioned.slice(16, 20),
    versioned.slice(20),
  ].join('-');
}

function sessionParts(sessionId: string) {
  const timestamp = Number.parseInt(sessionId.replaceAll('-', '').slice(0, 12), 16);
  const date = new Date(timestamp);
  const year = date.getFullYear().toString().padStart(4, '0');
  const month = (date.getMonth() + 1).toString().padStart(2, '0');
  const day = date.getDate().toString().padStart(2, '0');
  const stamp = [
    year,
    '-',
    month,
    '-',
    day,
    'T',
    date.getHours().toString().padStart(2, '0'),
    '-',
    date.getMinutes().toString().padStart(2, '0'),
    '-',
    date.getSeconds().toString().padStart(2, '0'),
  ].join('');
  return { year, month, day, stamp };
}

function messageRecord(text: string): string {
  return JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: text } });
}

test('host reads an active, date-indexed Codex session snapshot', async () => {
  const home = await mkdtemp(join(tmpdir(), 'context-health-test-'));
  const sessionId = sessionIdAt(Date.now());
  const signal = new AbortController().signal;
  const context = { signal } as Parameters<typeof entry.handlers.inspect>[1];
  try {
    const { year, month, day, stamp } = sessionParts(sessionId);
    const directory = join(home, 'sessions', year, month, day);
    await mkdir(directory, { recursive: true });
    const path = join(directory, `rollout-${stamp}-${sessionId}.jsonl`);
    await writeFile(path, `${messageRecord('expected active session')}\n{"type":"response_item"`);

    const result = await entry.handlers.inspect({ sessionId, codexHome: home }, context);
    assert.equal(result.entries[0].preview, 'expected active session');
    assert.ok(result.source?.endsWith(`.jsonl`));
    assert.ok(result.notices.some(notice => notice.includes('malformed log records')));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('host decompresses a dated Zstandard Codex session locally', async () => {
  const home = await mkdtemp(join(tmpdir(), 'context-health-test-'));
  const sessionId = sessionIdAt(Date.now() - 10_000);
  const signal = new AbortController().signal;
  const context = { signal } as Parameters<typeof entry.handlers.inspect>[1];
  try {
    const { year, month, day, stamp } = sessionParts(sessionId);
    const directory = join(home, 'sessions', year, month, day);
    await mkdir(directory, { recursive: true });
    const path = join(directory, `rollout-${stamp}-${sessionId}.jsonl.zst`);
    const log = `${messageRecord('expected compressed session')}\n`;
    await writeFile(path, zstdCompressSync(Buffer.from(log)));

    const result = await entry.handlers.inspect({ sessionId, codexHome: home }, context);
    assert.equal(result.entries[0].preview, 'expected compressed session');
    assert.ok(result.source?.endsWith(`.jsonl.zst`));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('host retains fallback lookup for dated logs when the session UUID date differs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'context-health-test-'));
  const sessionId = '01a08732-c44f-7c70-8824-291c6c849c76';
  const signal = new AbortController().signal;
  const context = { signal } as Parameters<typeof entry.handlers.inspect>[1];
  try {
    const path = join(home, 'sessions', '2026', '09', '09');
    await mkdir(path, { recursive: true });
    await writeFile(join(path, `rollout-2026-09-09T18-24-06-${sessionId}.jsonl`), `${messageRecord('expected session')}\n`);
    await writeFile(join(path, 'rollout-other.jsonl'), 'do not read');

    const result = await entry.handlers.inspect({ sessionId, codexHome: home }, context);
    assert.equal(result.entries[0].preview, 'expected session');
    assert.ok(result.source?.endsWith(`${sessionId}.jsonl`));

    const legacyId = randomUUID();
    const legacyPath = join(home, 'sessions', '2025', '10', '09');
    await mkdir(legacyPath, { recursive: true });
    await writeFile(join(legacyPath, `rollout-2025-10-09T00-16-39-${legacyId}.jsonl`), `${messageRecord('expected legacy UUID session')}\n`);
    const legacy = await entry.handlers.inspect({ sessionId: legacyId, codexHome: home }, context);
    assert.equal(legacy.entries[0].preview, 'expected legacy UUID session');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('host finds compressed archived sessions by ID suffix', async () => {
  const home = await mkdtemp(join(tmpdir(), 'context-health-test-'));
  const sessionId = randomUUID();
  const signal = new AbortController().signal;
  const context = { signal } as Parameters<typeof entry.handlers.inspect>[1];
  try {
    const archive = join(home, 'archived_sessions');
    await mkdir(archive, { recursive: true });
    const log = `${messageRecord('expected archived session')}\n`;
    await writeFile(join(archive, `rollout-2025-10-09T00-16-39-${sessionId}.jsonl.zst`), zstdCompressSync(Buffer.from(log)));
    await writeFile(join(archive, 'rollout-other.jsonl'), 'do not read');

    const result = await entry.handlers.inspect({ sessionId, codexHome: home }, context);
    assert.equal(result.entries[0].preview, 'expected archived session');
    assert.ok(result.source?.endsWith(`${sessionId}.jsonl.zst`));
    const missing = await entry.handlers.inspect({ sessionId: sessionIdAt(Date.now() - 30_000), codexHome: home }, context);
    assert.equal(missing.source, null);
    assert.equal(missing.entries.length, 0);
    assert.throws(() => hostContract.inspect.input.parse({ sessionId: '../../secret', codexHome: home }));
    await assert.rejects(async () => entry.handlers.inspect({ sessionId, codexHome: 'relative' }, context), /absolute/);
    await assert.rejects(async () => entry.handlers.inspect({ sessionId, codexHome: home }, { ...context, signal: AbortSignal.abort() }));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('host reports a broken compressed stream through the RPC handler', async () => {
  const home = await mkdtemp(join(tmpdir(), 'context-health-test-'));
  const sessionId = sessionIdAt(Date.now() - 40_000);
  const signal = new AbortController().signal;
  const context = { signal } as Parameters<typeof entry.handlers.inspect>[1];
  try {
    const { year, month, day, stamp } = sessionParts(sessionId);
    const directory = join(home, 'sessions', year, month, day);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `rollout-${stamp}-${sessionId}.jsonl.zst`), 'invalid zstd frame');
    await assert.rejects(async () => entry.handlers.inspect({ sessionId, codexHome: home }, context));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

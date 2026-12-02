import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { z } from 'zod';
import type { BbPluginApi, PluginRpcHandlers } from '@get-bb/plugin-sdk';
import plugin from '../src/server.ts';
import { rpcContract, type Breakdown } from '../src/contract.ts';
import { summarizeLocalTokens } from '../src/analyze.ts';

type Event = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>[number];
const oldSession = '01a08732-c44f-7c70-8824-291c6c849c76';
const newSession = '01a08732-c44f-7c70-8824-291c6c849c77';
const savedWindowUsage = { usedTokens: 12, modelContextWindow: 100, estimated: false };
const identity = (seq: number, sessionId: string): Event => ({ id: `e${seq}`, seq, threadId: 'thr_test', createdAt: seq, scope: { kind: 'thread' }, type: 'thread/identity', data: { providerThreadId: sessionId } });

// Drive the registered handler; no storage APIs are used by this plugin.
function inspection(boundary: number | null, events: Event[], windowUsage: typeof savedWindowUsage | null = savedWindowUsage, hostResult?: Partial<Breakdown>) {
  let inspect!: PluginRpcHandlers<typeof rpcContract>['inspect'];
  const requests: Array<Record<string, unknown>> = [];
  const hostCalls: Array<{ sessionId: string; codexHome: string }> = [];
  const detail: Breakdown = { entries: [], localTokens: summarizeLocalTokens([]), source: 'current-session.jsonl', compacted: false, notices: [], ...hostResult };
  const bb = {
    settings: { define: () => ({ get: async () => ({ codexHome: '/custom/codex' }) }) },
    hosts: { experimental_client: () => ({ call: async (_method: string, input: typeof hostCalls[number]) => { hostCalls.push(input); return detail; } }) },
    rpc: { register: (_contract: typeof rpcContract, handlers: PluginRpcHandlers<typeof rpcContract>) => { inspect = handlers.inspect; } },
    sdk: {
      threads: {
        get: async () => ({ providerId: 'codex', projectId: 'proj_test', environmentId: 'env_test' }),
        timeline: async () => ({ maxSeq: 25, contextBoundarySeq: boundary, ...(windowUsage ? { contextWindowUsage: windowUsage } : {}) }),
        events: { list: async (input: Record<string, unknown>) => {
          requests.push(input);
          return events.filter(e => (input.types as string[]).includes(e.type) && e.seq > Number(input.afterSeq ?? 0) && e.seq < Number(input.beforeSeq ?? Infinity)).sort((a, b) => b.seq - a.seq).slice(0, Number(input.limit));
        } },
      },
      environments: { get: async () => ({ hostId: 'host_test' }) },
      skills: { list: async () => ({ skills: [] }) },
    },
  } as unknown as BbPluginApi;
  plugin(bb);
  return {
    hostCalls, requests,
    async read(source: 'codex' | 'window' = 'codex'): Promise<z.infer<typeof rpcContract.inspect.output>> {
      return rpcContract.inspect.output.parse(await inspect(rpcContract.inspect.input.parse({ threadId: 'thr_test', source })));
    },
  };
}

test('Codex detail excludes identities from before or at the context-clear boundary', async () => {
  for (const seq of [10, 20]) {
    const run = inspection(20, [identity(seq, oldSession)]);
    const report = await run.read();
    assert.equal(run.hostCalls.length, 0);
    assert.equal(report.source, null);
    assert.deepEqual(report.entries, []);
    assert.deepEqual(report.localTokens, summarizeLocalTokens([]));
    assert.deepEqual(report.usage, savedWindowUsage);
    assert.ok(report.notices.some(n => n.includes('current context')));
  }
});

test('Codex detail selects the current identity within the timeline snapshot', async () => {
  const run = inspection(20, [identity(10, oldSession), identity(21, newSession), identity(30, oldSession)]);
  const report = await run.read();
  assert.deepEqual(run.hostCalls, [{ sessionId: newSession, codexHome: '/custom/codex' }]);
  assert.equal(run.requests[0].afterSeq, '20');
  assert.equal(run.requests[0].beforeSeq, '26');
  assert.equal(report.source, 'current-session.jsonl');
  assert.deepEqual(report.usage, savedWindowUsage);
});

test('Codex detail works for sessions that have never been cleared', async () => {
  const run = inspection(null, [identity(10, oldSession)]);
  assert.equal((await run.read()).source, 'current-session.jsonl');
  assert.equal(run.hostCalls[0].sessionId, oldSession);
});

test('saved window usage stays separate from locally counted session text', async () => {
  const estimatedUsage = { usedTokens: 79, modelContextWindow: 100, estimated: true };
  const detail: Breakdown = {
    entries: [], localTokens: summarizeLocalTokens([]), source: 'current-session.jsonl',
    compacted: false, notices: [],
  };
  const run = inspection(null, [identity(10, oldSession)], estimatedUsage);
  const report = await run.read();
  assert.deepEqual(report.usage, estimatedUsage);
  assert.deepEqual(report.localTokens, detail.localTokens);
  assert.equal(report.localTokens.tokens, 0);
  assert.equal(report.usage?.usedTokens, 79);
});

test('saved window usage is null when BB has no stored measurement', async () => {
  const report = await inspection(null, [], null).read();
  assert.equal(report.usage, null);
});

const counters = { totalTokens: 12, inputTokens: 10, outputTokens: 2, cachedInputTokens: 7, reasoningOutputTokens: 1 };
const sample: Event = { ...identity(22, newSession), type: 'thread/tokenUsage/updated', data: { providerThreadId: newSession, tokenUsage: { last: counters, total: { ...counters, totalTokens: 200 }, modelContextWindow: 100 } } };
const ring: Event = { ...identity(23, newSession), type: 'thread/contextWindowUsage/updated', data: { providerThreadId: newSession, contextWindowUsage: savedWindowUsage } };
const aligned = { usage: { ...counters, modelContextWindow: 100 }, categories: [{ category: 'Tool results', tokens: 4 }] };

test('window mode pins local categories to the paired ring sample, preserving the exact input and output', async () => {
  const run = inspection(null, [ring, sample], savedWindowUsage, { callSnapshot: aligned });
  const report = await run.read('window');
  assert.equal(rpcContract.inspect.input.parse({ threadId: 'thr_test' }).source, 'shared');
  assert.deepEqual(run.hostCalls, [{ sessionId: newSession, codexHome: '/custom/codex', target: { totalTokens: 12, modelContextWindow: 100, inputTokens: 10, outputTokens: 2, cumulativeTokens: 200 } }]);
  assert.deepEqual(report.callSnapshot, { ...aligned, usage: { ...aligned.usage, timestamp: new Date(22).toISOString() } });
});

test('window mode retains the measured split even when the log covers another call or is unavailable', async () => {
  for (const detail of [{ source: null }, { callSnapshot: { ...aligned, usage: { ...aligned.usage, inputTokens: 9, outputTokens: 3 } } }]) {
    const report: z.infer<typeof rpcContract.inspect.output> = await inspection(null, [ring, sample], savedWindowUsage, detail).read('window');
    assert.equal(report.callSnapshot?.usage.inputTokens, 10);
    assert.equal(report.callSnapshot?.categories, undefined);
  }
});

test('a newer child-agent measurement cannot replace the composer measurement, even at the same size', async () => {
  const main = { kind: 'turn' as const, turnId: 'main' }, child = { kind: 'turn' as const, turnId: 'child' };
  const start: Event = { ...identity(18, newSession), scope: main, type: 'turn/started', data: { providerThreadId: newSession } };
  const run = inspection(null, [
    start, { ...start, seq: 19, scope: child, data: { ...start.data, parentToolCallId: 'subagent' } },
    { ...sample, scope: main }, { ...ring, scope: main },
    { ...sample, seq: 24, scope: child, createdAt: 24 }, { ...ring, seq: 25, scope: child },
  ]);
  assert.equal((await run.read('window')).callSnapshot?.usage.timestamp, new Date(22).toISOString());
});

test('window mode never attributes a different ring, estimated usage, or measurements preceding a clear', async () => {
  for (const run of [
    inspection(null, [ring, { ...sample, data: { ...sample.data, providerThreadId: oldSession } }]),
    inspection(22, [ring, sample]), inspection(null, [ring, sample], { ...savedWindowUsage, usedTokens: 11 }),
    inspection(null, [ring, sample], { ...savedWindowUsage, estimated: true }),
  ]) {
    const report = await run.read('window');
    assert.equal(report.callSnapshot, undefined);
    assert.equal(run.hostCalls.length, 0);
  }
});

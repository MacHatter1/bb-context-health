import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { hostContract, rpcContract, type Breakdown, type CallSnapshot, type UsageTarget } from './contract.ts';
import { readSharedContext, relevantSkills } from './shared.ts';
import { summarizeLocalTokens } from './analyze.ts';
export { rpcContract } from './contract.ts';

type Events = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>;
type Window = { modelContextWindow: number; usedTokens: number };
type EventBounds = { threadId: string; afterSeq: string; beforeSeq: string; order: 'desc' };

// The Codex adapter emits usage and ring events together for each model response.
// Tie the split to that pair before opening a rollout that may already have advanced.
function ringSample(events: Events, window: Window) {
  const [ring, sample] = events;
  if (ring?.type !== 'thread/contextWindowUsage/updated' || sample?.type !== 'thread/tokenUsage/updated'
    || ring.data.providerThreadId !== sample.data.providerThreadId || sample.seq + 1 !== ring.seq
    || ring.scope.kind !== sample.scope.kind
    || (ring.scope.kind === 'turn' && sample.scope.kind === 'turn' && ring.scope.turnId !== sample.scope.turnId)) return;
  const meter = ring.data.contextWindowUsage, { last, total, modelContextWindow } = sample.data.tokenUsage;
  if (meter.estimated || meter.usedTokens !== window.usedTokens || meter.modelContextWindow !== window.modelContextWindow
    || last.totalTokens !== window.usedTokens || last.inputTokens + last.outputTokens !== last.totalTokens
    || modelContextWindow !== window.modelContextWindow) return;
  const usage: CallSnapshot['usage'] = {
    inputTokens: last.inputTokens, outputTokens: last.outputTokens, totalTokens: last.totalTokens,
    cachedInputTokens: last.cachedInputTokens, reasoningOutputTokens: last.reasoningOutputTokens,
    modelContextWindow, timestamp: new Date(sample.createdAt).toISOString(),
  };
  return { usage, sessionId: sample.data.providerThreadId, cumulativeTokens: total.totalTokens };
}

async function readRingSample(sdk: BbPluginApi['sdk'], bounds: EventBounds, window: Window) {
  if (window.modelContextWindow <= 0 || window.usedTokens < 0) return;
  const [starts, recent] = await Promise.all([
    sdk.threads.events.list({ ...bounds, types: ['turn/started'], limit: '100' }),
    sdk.threads.events.list({ ...bounds, types: ['thread/contextWindowUsage/updated'], limit: '100' }),
  ]);
  const turns = new Map<string, boolean>();
  for (const start of starts) {
    if (start.type === 'turn/started' && start.scope.kind === 'turn') turns.set(start.scope.turnId, !start.data.parentToolCallId);
  }
  let rings = recent;
  for (let page = 0; page < 10; page++) {
    for (const ring of rings) {
      // Child-agent usage is interleaved in the same thread. BB's composer shows the main turn.
      if (ring.scope.kind === 'turn') {
        const main = turns.get(ring.scope.turnId);
        if (main === undefined) return;
        if (!main) continue;
      }
      const [sample] = await sdk.threads.events.list({ ...bounds, beforeSeq: String(ring.seq), types: ['thread/tokenUsage/updated'], limit: '1' });
      return sample && ringSample([ring, sample], window);
    }
    if (rings.length < 100 || page === 9) return;
    const beforeSeq = String(rings[rings.length - 1].seq);
    rings = await sdk.threads.events.list({ ...bounds, beforeSeq, types: ['thread/contextWindowUsage/updated'], limit: '100' });
  }
}

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({ codexHome: { type: 'string', label: 'Codex home on the thread host', description: 'Leave blank for CODEX_HOME or ~/.codex. Used only to read session logs.', default: '' } });
  const host = bb.hosts.experimental_client({ contract: hostContract });
  bb.rpc.register(rpcContract, {
    async inspect({ threadId, source }) {
      // BB renamed summaryOnly to deferContent; each SDK reads its supported field.
      const timelineQuery = { threadId, summaryOnly: 'true', deferContent: 'true', segmentLimit: '1' } as const;
      const [thread, timeline] = await Promise.all([
        bb.sdk.threads.get({ threadId }),
        bb.sdk.threads.timeline(timelineQuery),
      ]);
      let breakdown: Breakdown = { entries: [], localTokens: summarizeLocalTokens([]), source: null, compacted: false, notices: [] };
      const windowUsage = timeline.contextWindowUsage;
      const bounds = { threadId, afterSeq: String(timeline.contextBoundarySeq ?? 0), beforeSeq: String(timeline.maxSeq + 1), order: 'desc' as const };
      if (source === 'shared') {
        breakdown = await readSharedContext(bb.sdk, threadId, timeline.maxSeq, timeline.contextBoundarySeq);
      } else if (source === 'window' && (!windowUsage || windowUsage.estimated)) {
        breakdown.notices.push(windowUsage ? 'BB marked this window measurement as an estimate.' : 'BB has not recorded window usage for this thread yet.');
      } else if (thread.providerId !== 'codex') {
        breakdown.notices.push('Per-call content inspection is available for Codex sessions.');
      } else {
        try {
          let sessionId: string | undefined, target: UsageTarget | undefined;
          if (source === 'window' && windowUsage) {
            const sample = await readRingSample(bb.sdk, bounds, windowUsage);
            if (sample) {
              sessionId = sample.sessionId;
              breakdown.callSnapshot = { usage: sample.usage };
              target = { totalTokens: windowUsage.usedTokens, modelContextWindow: windowUsage.modelContextWindow,
                inputTokens: sample.usage.inputTokens, outputTokens: sample.usage.outputTokens, cumulativeTokens: sample.cumulativeTokens };
            } else {
              breakdown.notices.push('The matching pair of BB usage events is unavailable for this window measurement.');
            }
          } else {
            const [identity] = await bb.sdk.threads.events.list({ ...bounds, types: ['thread/identity'], limit: '1' });
            if (identity?.type === 'thread/identity' && identity.seq > (timeline.contextBoundarySeq ?? 0) && identity.seq <= timeline.maxSeq) sessionId = identity.data.providerThreadId;
            else breakdown.notices.push('The provider has not recorded a session identity for the current context yet.');
          }
          if (sessionId && !thread.environmentId) breakdown.notices.push('This thread has no attached environment yet.');
          if (sessionId && thread.environmentId) {
            const [environment, config] = await Promise.all([bb.sdk.environments.get({ environmentId: thread.environmentId }), settings.get()]);
            const detail = await host.call('inspect', { sessionId, codexHome: config.codexHome, ...(target && { target }) }, { hostId: environment.hostId });
            if (source === 'window') {
              breakdown.source = detail.source;
              breakdown.compacted = detail.compacted;
              const match = detail.callSnapshot;
              if (match && target && breakdown.callSnapshot && match.usage.totalTokens === target.totalTokens
                && match.usage.modelContextWindow === target.modelContextWindow && match.usage.inputTokens === target.inputTokens
                && match.usage.outputTokens === target.outputTokens && match.categories) {
                breakdown.callSnapshot.categories = match.categories;
              } else {
                breakdown.notices.push('The local session log has no identifiable input for this exact measurement.');
              }
              breakdown.notices.push(...detail.notices);
            } else breakdown = { ...detail, localTokens: detail.localTokens ?? summarizeLocalTokens(detail.entries) };
          }
        } catch (error) { breakdown.notices.push(`Detailed inspection unavailable: ${error instanceof Error ? error.message : String(error)}`); }
      }
      let skills: Awaited<ReturnType<typeof bb.sdk.skills.list>>['skills'] = [];
      if (source !== 'window') {
        try {
          const inventory = await bb.sdk.skills.list({ projectId: thread.projectId, environmentId: thread.environmentId });
          skills = relevantSkills(inventory.skills, thread.providerId);
          if (skills.length > 1500) breakdown.notices.push('Skill inventory limited to 1,500 entries.');
        } catch (error) { breakdown.notices.push(`Skill inventory unavailable: ${error instanceof Error ? error.message : String(error)}`); }
      }
      return {
        ...breakdown,
        usage: windowUsage ?? null,
        skills: skills.slice(0, 1500),
        provider: thread.providerId,
        updatedAt: Date.now(),
      };
    },
  });
}

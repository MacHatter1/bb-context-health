import { parseDocument } from 'yaml';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import type { Breakdown, CallSnapshot, Entry, UsageTarget } from './contract.ts';

export const MAX_ENTRIES = 1500;
export const PREVIEW_LIMIT = 1200;
export const TOKENIZER = 'o200k_base' as const;
const literalTranscriptOptions = { disallowedSpecial: new Set<string>() };
export const countLocalTokens = (text: string) => countTokens(text, literalTranscriptOptions);
// Kept for callers that used the original character-based helper. Context entries use countLocalTokens.
export const estimateTokens = (text: string) => Math.ceil(Array.from(text).length / 4);
function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseCallUsage(value: unknown, modelContextWindow: unknown, timestamp: unknown): CallSnapshot['usage'] | undefined {
  const usage = record(value);
  const inputTokens = finiteNumber(usage.input_tokens), outputTokens = finiteNumber(usage.output_tokens);
  const totalTokens = finiteNumber(usage.total_tokens);
  const window = finiteNumber(modelContextWindow);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined || window === undefined || window === 0) return undefined;
  const parsed: CallSnapshot['usage'] = { inputTokens, outputTokens, totalTokens, modelContextWindow: window };
  const cachedInputTokens = finiteNumber(usage.cached_input_tokens);
  const reasoningOutputTokens = finiteNumber(usage.reasoning_output_tokens);
  if (cachedInputTokens !== undefined) parsed.cachedInputTokens = cachedInputTokens;
  if (reasoningOutputTokens !== undefined) parsed.reasoningOutputTokens = reasoningOutputTokens;
  if (typeof timestamp === 'string' && timestamp.length > 0) parsed.timestamp = timestamp;
  return parsed;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function toolDefinitionSignature(value: unknown): string {
  const tool = record(value), fn = record(tool.function);
  const name = text(tool.name) || text(fn.name);
  const description = text(tool.description) || text(fn.description);
  const schema = tool.inputSchema ?? tool.parameters ?? fn.parameters;
  const strict = tool.strict ?? fn.strict;
  return stableJson({ name, description, schema, strict });
}

export function summarizeLocalTokens(entries: Entry[]) {
  const categories = new Map<string, { tokens: number; characters: number; entries: number }>();
  let tokens = 0, characters = 0;
  for (const entry of entries) {
    tokens += entry.tokens;
    characters += entry.characters;
    const category = categories.get(entry.category) ?? { tokens: 0, characters: 0, entries: 0 };
    category.tokens += entry.tokens;
    category.characters += entry.characters;
    category.entries++;
    categories.set(entry.category, category);
  }
  return {
    algorithm: TOKENIZER,
    tokens,
    characters,
    entries: entries.length,
    categories: [...categories.entries()].map(([category, totals]) => ({ category, ...totals })).sort((a, b) => b.tokens - a.tokens),
  };
}
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => typeof value === 'string' ? value : '';
function content(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => text(record(part).text)).filter(Boolean).join('\n');
}
const TYPED_MEDIA_PARTS = new Set(['image', 'input_image', 'output_image', 'image_url', 'audio', 'input_audio', 'output_audio', 'audio_url', 'video', 'input_video', 'output_video']);
function containsTypedMedia(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsTypedMedia);
  if (value === null || typeof value !== 'object') return false;
  const p = record(value), type = text(p.type).toLowerCase();
  if (TYPED_MEDIA_PARTS.has(type)) return true;
  return Object.values(p).some(containsTypedMedia);
}

// Require both a skill-file reference and returned skill frontmatter; mentions alone are not load evidence.
export function loadedSkillEvidence(call: string, output: string) {
  const strings = (value: unknown): string => typeof value === 'string' ? value : value && typeof value === 'object' ? Object.values(value).map(strings).join('\n') : '';
  const isSkillPath = (path: string) => /(?:^|[\\/])SKILL\.md$/.test(path);
  const pathsIn = (value: unknown, key = ''): string[] => {
    if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, part]) => pathsIn(part, key));
    if (typeof value !== 'string') return [];
    // Structured file arguments are already decoded; preserve spaces and backslashes.
    if (/^(?:path|file_path|filePath|filename|file)$/.test(key)) return isSkillPath(value) ? [value] : [];
    // Keep quoted shell arguments intact, and recognise escaped spaces in bare paths.
    return [...value.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|((?:\\.|[^\s"'`\\;|&(){}\[\],])+)/g)]
      .map(match => match[1] !== undefined ? match[1].replace(/\\(["\\$`])/g, '$1') : match[2] ?? match[3].replace(/\\(.)/g, '$1'))
      .filter(isSkillPath);
  };
  let argumentsValue: unknown = call;
  try { argumentsValue = JSON.parse(call); } catch { /* Raw command text. */ }
  try { output = strings(JSON.parse(output)); } catch { /* Raw tool output. */ }
  const paths = pathsIn(argumentsValue);
  const frontmatter = output.match(/^---[\t ]*\r?\n([\s\S]*?)^---[\t ]*(?:\r?\n|$)/m)?.[1];
  if (paths.length !== 1 || frontmatter === undefined) return undefined;
  try {
    const document = parseDocument(frontmatter);
    if (document.errors.length) return undefined;
    const fields = record(document.toJSON());
    const name = text(fields.name).trim();
    if (!name || !text(fields.description).trim()) return undefined;
    return { name, filePath: paths[0] };
  } catch { return undefined; }
}

export function createAnalyzer(target?: UsageTarget) {
  let entries: Entry[] = [], base: Entry[] = [], state: Entry[] = [];
  let compacted = false, malformed = 0, omitted = 0, id = 0;
  let baseInstructionText = '';
  let baseInstructionEntry: Entry | undefined;
  let pendingInputCategories: CallSnapshot['categories'] | undefined;
  let pendingInputCaptured = false, inputHistoryComplete = true;
  const baseToolEntries = new Map<Entry, string>();
  const baseToolSignatures = new Set<string>();
  const entryBodies = new WeakMap<Entry, string>();
  const stateInstructionEntries = new Set<Entry>();
  const promptToolSignatures = new Set<string>(), namespaceSignatures = new Set<string>();
  let lastCall: {
    turnId?: string;
    responseId?: string;
    usage: CallSnapshot['usage'];
    categories?: CallSnapshot['categories'];
    ordinal: number;
  } | undefined;
  let sawCallRecord = false;
  let legacySample: { fingerprint: string; categories?: CallSnapshot['categories'] } | undefined;
  const matchedCalls = new Map<string, CallSnapshot>();
  let sequence = 0;
  let omittedTokens = 0, omittedCharacters = 0;
  const omittedCategories = new Map<string, { tokens: number; characters: number; entries: number }>();
  const calls = new Map<string, { name: string; input: string }>();
  const add = (targetEntries: Entry[], category: string, title: string, body: string) => {
    if (!body) return undefined;
    const entry: Entry = { id: String(++id), category, title, characters: Array.from(body).length,
      tokens: countLocalTokens(body), preview: body.slice(0, PREVIEW_LIMIT) };
    targetEntries.push(entry);
    if (category === 'Instructions' && target) entryBodies.set(entry, body);
    return entry;
  };
  function inputCategories(): CallSnapshot['categories'] {
    const hasRecordedCatalogue = entries.some(e => e.category === 'Skills catalogue');
    const uniqueBase = base.filter(entry => {
      const signature = baseToolEntries.get(entry);
      return signature === undefined || !promptToolSignatures.has(signature);
    });
    const all = [...uniqueBase, ...(hasRecordedCatalogue ? [] : state), ...entries];
    const metadataInstructionBodies = new Set<string>([baseInstructionText]);
    for (const entry of hasRecordedCatalogue ? [] : stateInstructionEntries) {
      const body = entryBodies.get(entry);
      if (body) metadataInstructionBodies.add(body);
    }
    const retainedMetadataInstructions = new Set<string>();
    const unique = all.filter(entry => {
      if (entry.category !== 'Instructions') return true;
      const body = entryBodies.get(entry);
      if (!body || !metadataInstructionBodies.has(body)) return true;
      const isMetadata = entry === baseInstructionEntry || stateInstructionEntries.has(entry);
      if (!isMetadata) return false;
      if (retainedMetadataInstructions.has(body)) return false;
      retainedMetadataInstructions.add(body);
      return true;
    });
    const summary = summarizeLocalTokens(unique);
    const categories = new Map(summary.categories.map(category => [category.category, category.tokens]));
    for (const [name, totals] of omittedCategories) categories.set(name, (categories.get(name) ?? 0) + totals.tokens);
    return [...categories].map(([category, tokens]) => ({ category, tokens })).sort((a, b) => b.tokens - a.tokens);
  }
  function captureInput(): void {
    if (!target || pendingInputCaptured) return;
    pendingInputCaptured = true;
    if (inputHistoryComplete) pendingInputCategories = inputCategories();
  }
  function matchesTarget(usage: CallSnapshot['usage'], cumulativeTokens?: number): boolean {
    if (!target || usage.totalTokens !== target.totalTokens || usage.modelContextWindow !== target.modelContextWindow) return false;
    if (target.inputTokens !== undefined && usage.inputTokens !== target.inputTokens) return false;
    if (target.outputTokens !== undefined && usage.outputTokens !== target.outputTokens) return false;
    return target.cumulativeTokens === undefined || cumulativeTokens === target.cumulativeTokens;
  }
  function sameUsage(a: CallSnapshot['usage'], b: CallSnapshot['usage']): boolean {
    return a.inputTokens === b.inputTokens && a.outputTokens === b.outputTokens && a.totalTokens === b.totalTokens;
  }
  function addToolDefinition(targetEntries: Entry[], value: unknown, titlePrefix = ''): void {
    const tool = record(value), fn = record(tool.function);
    const name = text(tool.name) || text(fn.name) || 'Tool definition';
    const signature = toolDefinitionSignature(value);
    if (!signature) return;
    if (targetEntries === base && baseToolSignatures.has(signature)) return;
    if (targetEntries === entries && promptToolSignatures.has(signature)) return;
    const title = titlePrefix ? `${titlePrefix}.${name}` : name;
    const entry = add(targetEntries, 'Tool definitions', title, JSON.stringify(value));
    if (!entry) return;
    if (targetEntries === base) {
      baseToolEntries.set(entry, signature);
      baseToolSignatures.add(signature);
    } else if (targetEntries === entries) promptToolSignatures.add(signature);
  }
  function readAdditionalTools(targetEntries: Entry[], value: unknown): void {
    const tool = record(value), name = text(tool.name) || 'Tool namespace';
    const nested = Array.isArray(tool.tools) ? tool.tools : [];
    if (tool.type === 'namespace' && nested.length) {
      const header = { type: tool.type, name, description: tool.description };
      const signature = stableJson(header);
      if (!namespaceSignatures.has(signature)) {
        namespaceSignatures.add(signature);
        add(targetEntries, 'Tool definitions', name, JSON.stringify(header));
      }
      for (const child of nested) {
        const childSignature = toolDefinitionSignature(child);
        if (promptToolSignatures.has(childSignature)) continue;
        addToolDefinition(targetEntries, child, name);
      }
    } else addToolDefinition(targetEntries, value);
  }
  function isModelOutputResponseItem(p: Record<string, unknown>): boolean {
    const kind = text(p.type);
    return kind === 'reasoning' || kind === 'function_call' || kind === 'custom_tool_call'
      || (kind === 'message' && text(p.role) === 'assistant');
  }
  function finishCall(p: Record<string, unknown>, timestamp: unknown, currentSequence: number): void {
    if (!target) return;
    const usage = parseCallUsage(p.usage, target.modelContextWindow, timestamp);
    if (!usage) return;
    const turnId = text(p.turn_id) || undefined;
    const responseId = text(p.response_id) || undefined;
    sawCallRecord = true;
    lastCall = { turnId, responseId, usage, categories: pendingInputCategories, ordinal: currentSequence };
    pendingInputCategories = undefined;
    pendingInputCaptured = false;
  }
  function matchedTokenCount(info: Record<string, unknown>, timestamp: unknown, currentSequence: number): void {
    if (!target) return;
    const usage = parseCallUsage(info.last_token_usage, info.model_context_window, timestamp);
    if (!usage) return;
    const cumulative = finiteNumber(record(info.total_token_usage).total_tokens);
    const infoTurnId = text(info.turn_id);
    const fingerprint = JSON.stringify([target.turnId ?? infoTurnId, usage.inputTokens, usage.outputTokens,
      usage.totalTokens, usage.modelContextWindow, cumulative]);
    // Old rollouts have only token_count. Repeated reports for one call keep its frozen input.
    if (!sawCallRecord && legacySample?.fingerprint !== fingerprint) {
      legacySample = { fingerprint, categories: pendingInputCategories };
      pendingInputCategories = undefined;
      pendingInputCaptured = false;
    }
    if (!matchesTarget(usage, cumulative) || (target.turnId && infoTurnId && infoTurnId !== target.turnId)) return;
    const call = lastCall && lastCall.ordinal < currentSequence && sameUsage(lastCall.usage, usage)
      && (!target.turnId || lastCall.turnId === target.turnId) ? lastCall : undefined;
    if (target.turnId && !call) return;
    if (call) {
      const key = call.responseId || `legacy-${call.ordinal}`;
      matchedCalls.set(key, { usage, ...(call.categories ? { categories: call.categories } : {}) });
    } else if (!target.turnId) {
      // A record without a paired modern call can confirm usage, but cannot safely identify content categories.
      const key = `unpaired-${fingerprint}`;
      matchedCalls.set(key, { usage, ...(!sawCallRecord && legacySample?.categories ? { categories: legacySample.categories } : {}) });
    }
  }
  function keepOmitted(entry: Entry) {
    omittedTokens += entry.tokens;
    omittedCharacters += entry.characters;
    const category = omittedCategories.get(entry.category) ?? { tokens: 0, characters: 0, entries: 0 };
    category.tokens += entry.tokens;
    category.characters += entry.characters;
    category.entries++;
    omittedCategories.set(entry.category, category);
  }
  function skills(target: Entry[], body: string) {
    // Partition catalogue lines, preserving all remaining instructions without double counting.
    let rest = '';
    for (const line of body.split(/(?<=\n)/)) {
      const match = line.match(/^- ([^\n]+?): (.*\(file: .*\).*)/);
      if (match) add(target, 'Skills catalogue', match[1], line);
      else rest += line;
    }
    add(target, 'Instructions', 'Skill catalogue guidance', rest);
  }
  function updateWorldState(p: Record<string, unknown>): void {
    const update = record(p.state);
    if (p.full === true) {
      state = [];
      stateInstructionEntries.clear();
    }
    if ('host_skills' in update) {
      const removed = state.filter(e => e.category === 'Skills catalogue' || e.title === 'Skill catalogue guidance');
      for (const entry of removed) stateInstructionEntries.delete(entry);
      state = state.filter(e => e.category !== 'Skills catalogue' && e.title !== 'Skill catalogue guidance');
      const start = state.length;
      skills(state, text(record(update.host_skills).body));
      for (const entry of state.slice(start)) if (entry.category === 'Instructions') stateInstructionEntries.add(entry);
    }
  }
  function addTaggedInput(p: Record<string, unknown>, role: string): boolean {
    const kinds = record(p.internal_chat_message_metadata_passthrough).content_item_kinds;
    if (!Array.isArray(kinds) || !Array.isArray(p.content) || kinds.length !== p.content.length) return false;
    // Codex labels injected project instructions and environment details even when their wire role is user.
    const groups: Record<string, string> = {
      'agents_md.instructions': 'Project instructions (AGENTS.md)',
      'environments.environment_context': 'Environment context',
      'memories.instructions': 'Memory instructions',
      'tools.deferred_namespaces': 'Tool catalogue',
    };
    if (!kinds.some(kind => typeof kind === 'string' && (Object.hasOwn(groups, kind) || kind === 'host_skills.instructions'))) return false;
    const fallback = role === 'user' ? 'User messages' : 'Instructions';
    p.content.forEach((part, index) => {
      const body = text(record(part).text), kind = text(kinds[index]);
      if (kind === 'host_skills.instructions') skills(entries, body);
      else add(entries, Object.hasOwn(groups, kind) ? groups[kind] : fallback, kind || role, body);
    });
    return true;
  }
  function message(p: Record<string, unknown>) {
    const kind = text(p.type);
    if (kind === 'message') {
      const body = content(p.content), role = text(p.role);
      if ((role === 'developer' || role === 'system') && body === baseInstructionText) return;
      if (target && (role === 'user' || role === 'developer' || role === 'system') && addTaggedInput(p, role)) return;
      if ((role === 'developer' || role === 'system') && /^### Available skills[\t ]*\r?$/m.test(body)) skills(entries, body);
      else add(entries, role === 'developer' || role === 'system' ? 'Instructions' : role === 'assistant' ? 'Assistant messages' : 'User messages', `${role || 'Unknown'} message`, body);
    } else if (kind === 'additional_tools') {
      if (Array.isArray(p.tools)) for (const value of p.tools) readAdditionalTools(entries, value);
    } else if (kind === 'function_call' || kind === 'custom_tool_call') {
      const name = text(p.name) || 'Tool call';
      calls.set(text(p.call_id), { name, input: text(p.arguments) || text(p.input) });
      add(entries, 'Tool calls', name, text(p.arguments) || text(p.input));
    } else if (kind === 'function_call_output' || kind === 'custom_tool_call_output') {
      const call = calls.get(text(p.call_id));
      const body = content(p.output) || (containsTypedMedia(p.output) ? '' : JSON.stringify(p.output ?? ''));
      add(entries, 'Tool results', `${call?.name || 'Tool'} result`, body);
      const evidence = loadedSkillEvidence(call?.input ?? '', body);
      if (evidence && entries.length) entries[entries.length - 1].loadedSkill = evidence;
    } else if (kind === 'reasoning') {
      add(entries, 'Reasoning summaries', 'Visible reasoning summary', content(p.summary) || content(p.content));
    }
  }
  return {
    push(line: string) {
      let r: Record<string, unknown>;
      try { r = record(JSON.parse(line)); } catch {
        malformed++;
        inputHistoryComplete = false;
        pendingInputCategories = undefined;
        pendingInputCaptured = false;
        lastCall = undefined;
        legacySample = undefined;
        return;
      }
      const currentSequence = ++sequence;
      const p = record(r.payload);
      const recordType = text(r.type);
      if (recordType === 'event_msg' && p.type === 'token_count') matchedTokenCount(record(p.info), r.timestamp, currentSequence);
      else if (recordType === 'token_usage_record') finishCall(p, r.timestamp, currentSequence);
      if (recordType === 'response_item') {
        if (isModelOutputResponseItem(p)) captureInput();
        message(p);
      }
      if (r.type === 'session_meta') {
        base = [];
        baseToolEntries.clear();
        baseToolSignatures.clear();
        baseInstructionText = text(record(p.base_instructions).text);
        baseInstructionEntry = add(base, 'Instructions', 'Base instructions', baseInstructionText);
        if (Array.isArray(p.dynamic_tools)) for (const tool of p.dynamic_tools) addToolDefinition(base, tool);
      } else if (r.type === 'world_state') {
        updateWorldState(p);
      } else if (r.type === 'compacted') {
        pendingInputCategories = undefined;
        pendingInputCaptured = false;
        lastCall = undefined;
        legacySample = undefined;
        inputHistoryComplete = Array.isArray(p.replacement_history);
        compacted = true; entries = []; omitted = 0; omittedTokens = 0; omittedCharacters = 0; omittedCategories.clear(); calls.clear();
        promptToolSignatures.clear();
        namespaceSignatures.clear();
        if (Array.isArray(p.replacement_history)) p.replacement_history.forEach(v => message(record(v)));
        else add(entries, 'Compaction summary', 'Retained summary', text(p.message));
      }
      if (entries.length > MAX_ENTRIES) {
        const count = entries.length - MAX_ENTRIES;
        for (const entry of entries.slice(0, count)) keepOmitted(entry);
        omitted += count;
        entries = entries.slice(-MAX_ENTRIES);
      }
    },
    finish(): Breakdown & { callSnapshot?: CallSnapshot } {
      // world_state mirrors the injected catalogue on newer Codex versions.
      const hasRecordedCatalogue = entries.some(e => e.category === 'Skills catalogue');
      const all = [...base, ...(hasRecordedCatalogue ? [] : state), ...entries];
      const localTokens = summarizeLocalTokens(all);
      localTokens.tokens += omittedTokens;
      localTokens.characters += omittedCharacters;
      localTokens.entries += omitted;
      const categoryTotals = new Map(localTokens.categories.map(category => [category.category, category]));
      for (const [name, totals] of omittedCategories) {
        const category = categoryTotals.get(name);
        if (category) {
          category.tokens += totals.tokens;
          category.characters += totals.characters;
          category.entries += totals.entries;
        } else categoryTotals.set(name, { category: name, ...totals });
      }
      localTokens.categories = [...categoryTotals.values()].sort((a, b) => b.tokens - a.tokens);
      let callSnapshot: CallSnapshot | undefined;
      if (target && matchedCalls.size) {
        const matches = [...matchedCalls.values()];
        callSnapshot = { usage: matches[0].usage, ...(matches.length === 1 && matches[0].categories ? { categories: matches[0].categories } : {}) };
      }
      return { entries: all.sort((a, b) => b.tokens - a.tokens).slice(0, MAX_ENTRIES), localTokens, source: null, compacted, ...(callSnapshot ? { callSnapshot } : {}),
        notices: [
          'Recorded text is tokenized locally with o200k_base, entry by entry. The total is the sum of those entries, without model message framing, and is not a reconstruction of the full request.',
          'o200k_base is the OpenAI GPT encoding. Other model families may tokenize the same text differently. Typed image, audio, and video payload bytes are excluded; only recorded text parts are counted. Hidden prompts, encrypted reasoning, and provider-side truncation are not fully measurable.',
          'Skills catalogue entries are descriptions, not loaded skill bodies. Read skill files appear within tool results.',
          ...(compacted ? ['A compaction was recorded. Conversation entries use the latest recorded replacement history or summary.'] : []),
          ...(malformed ? [`${malformed} incomplete or malformed log records were skipped.`] : []),
          ...(omitted || all.length > MAX_ENTRIES ? ['Large session: the breakdown is limited to 1,500 entries and may omit older content.'] : []),
        ] };
    },
  };
}

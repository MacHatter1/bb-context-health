import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnalyzer, countLocalTokens, estimateTokens, MAX_ENTRIES, loadedSkillEvidence } from '../src/analyze.ts';
const row = (type: string, payload: unknown) => JSON.stringify({ type, payload });
test('partitions skill catalogue without duplicate counts and ignores event mirrors', () => {
  const a = createAnalyzer();
  const body = '### Available skills\n- debug: Find bugs (file: /skills/debug/SKILL.md)\n';
  a.push(row('session_meta', { base_instructions: { text: 'base' }, dynamic_tools: [{ name: 'read', description: 'Read' }] }));
  a.push(row('world_state', { full: true, state: { host_skills: { body } } }));
  a.push(row('event_msg', { type: 'agent_message', message: 'must not count' }));
  a.push(row('response_item', { type: 'function_call_output', output: 'hello' }));
  const result = a.finish();
  assert.equal(result.entries.filter(e => e.category === 'Skills catalogue').length, 1);
  assert.equal(result.entries.filter(e => ['Skills catalogue', 'Instructions'].includes(e.category)).reduce((n,e) => n + e.characters, 0), body.length + 4);
  assert.equal(result.entries.find(e => e.category === 'Tool results')?.characters, 5);
  assert.ok(!JSON.stringify(result).includes('must not count'));
});
test('the window uses Codex component tags to distinguish injected project context from user text', () => {
  const a = createAnalyzer({ totalTokens: 50, inputTokens: 48, outputTokens: 2, modelContextWindow: 100, cumulativeTokens: 250 });
  a.push(row('response_item', {
    type: 'message', role: 'user',
    content: ['Project rules', 'Host details', 'Question'].map(text => ({ type: 'input_text', text })),
    internal_chat_message_metadata_passthrough: { content_item_kinds: ['agents_md.instructions', 'environments.environment_context', 'user.text'] },
  }));
  a.push(row('response_item', { type: 'message', role: 'assistant', content: 'Answer' }));
  const last = { total_tokens: 50, input_tokens: 48, output_tokens: 2 };
  a.push(row('token_usage_record', { usage: last, response_id: 'measured' }));
  a.push(row('event_msg', { type: 'token_count', info: { model_context_window: 100, last_token_usage: last, total_token_usage: { total_tokens: 250 } } }));
  const names = a.finish().callSnapshot?.categories?.map(g => g.category).sort();
  assert.deepEqual(names, ['Environment context', 'Project instructions (AGENTS.md)', 'User messages']);
});
test('compaction replaces history and full world state replaces stale skills', () => {
  const a = createAnalyzer();
  a.push(row('world_state', { full: true, state: { host_skills: { body: '- old: Old (file: old)' } } }));
  a.push(row('response_item', { type: 'message', role: 'user', content: 'discard' }));
  a.push(row('compacted', { replacement_history: [{ type: 'message', role: 'user', content: 'retained' }] }));
  a.push(row('world_state', { full: true, state: {} }));
  assert.deepEqual(a.finish().entries.map(e => e.preview), ['retained']);
  assert.equal(a.finish().compacted, true);
});
test('matches exact Codex counters and freezes the breakdown before the sampled response output', () => {
  const target = { totalTokens: 108, inputTokens: 100, outputTokens: 8, modelContextWindow: 1000,
    cumulativeTokens: 500, turnId: 'turn-sampled' };
  const a = createAnalyzer(target);
  const usage = { input_tokens: 100, cached_input_tokens: 96, output_tokens: 8, reasoning_output_tokens: 2, total_tokens: 108 };
  a.push(row('session_meta', { base_instructions: { text: 'base instructions' } }));
  a.push(row('response_item', { type: 'message', role: 'user', content: 'question before sample' }));
  a.push(row('event_msg', { type: 'item_completed', turn_id: 'turn-before', item: { type: 'Reasoning', id: 'old-reasoning' } }));
  a.push(row('response_item', { type: 'reasoning', summary: 'old answer reasoning' }));
  a.push(row('response_item', { type: 'message', role: 'assistant', content: 'old answer' }));
  a.push(row('token_usage_record', { turn_id: 'turn-before', response_id: 'old-response', usage: {
    input_tokens: 80, output_tokens: 4, total_tokens: 84,
  } }));
  a.push(row('event_msg', { type: 'item_completed', item: { type: 'McpToolCall' } }));
  a.push(row('response_item', { type: 'custom_tool_call_output', call_id: 'old-call', output: 'tool result in current input' }));
  a.push(row('event_msg', { type: 'item_completed', turn_id: 'turn-sampled', item: { type: 'Reasoning', id: 'sample-reasoning' } }));
  a.push(row('response_item', { type: 'reasoning', summary: 'sampled output reasoning' }));
  a.push(row('event_msg', { type: 'item_completed', turn_id: 'turn-sampled', item: { type: 'AgentMessage', id: 'sample-message' } }));
  a.push(row('response_item', { type: 'message', role: 'assistant', content: 'sampled answer' }));
  a.push(row('token_usage_record', { turn_id: 'turn-sampled', response_id: 'sample-response', usage }));
  a.push(row('event_msg', { type: 'token_count', info: {
    model_context_window: 1000, last_token_usage: usage, total_token_usage: { total_tokens: 500 },
  } }));
  a.push(row('response_item', { type: 'custom_tool_call_output', call_id: 'sample-call', output: 'post-sample tool output' }));

  const result = a.finish().callSnapshot;
  assert.deepEqual(result?.usage, {
    inputTokens: 100, outputTokens: 8, totalTokens: 108, modelContextWindow: 1000,
    cachedInputTokens: 96, reasoningOutputTokens: 2,
  });
  const categories = new Map(result?.categories?.map(category => [category.category, category.tokens]));
  assert.equal(categories?.get('User messages'), countLocalTokens('question before sample'));
  assert.equal(categories?.get('Tool results'), countLocalTokens('tool result in current input'));
  assert.equal(categories?.get('Assistant messages'), countLocalTokens('old answer'));
  assert.equal(categories?.get('Reasoning summaries'), countLocalTokens('old answer reasoning'));
  assert.ok(!categories?.has('Tool calls'));
  assert.ok(categories?.get('Instructions'));
});
test('legacy token counts advance the input boundary and ignore repeated usage notices', () => {
  const a = createAnalyzer({ totalTokens: 20, modelContextWindow: 100, cumulativeTokens: 30 });
  const usage = (size: number, cumulative: number) => row('event_msg', { type: 'token_count', info: {
    model_context_window: 100, last_token_usage: { total_tokens: size, input_tokens: size - 1, output_tokens: 1 },
    total_token_usage: { total_tokens: cumulative },
  } });
  a.push(row('response_item', { type: 'message', role: 'assistant', content: 'first reply' }));
  a.push(usage(10, 10));
  a.push(row('response_item', { type: 'message', role: 'user', content: 'second question' }));
  a.push(usage(10, 10));
  a.push(row('response_item', { type: 'message', role: 'assistant', content: 'second reply' }));
  a.push(usage(20, 30));
  a.push(usage(20, 30));
  const cats = new Map(a.finish().callSnapshot?.categories?.map(g => [g.category, g.tokens]));
  assert.equal(cats.get('User messages'), countLocalTokens('second question'));
  assert.equal(cats.get('Assistant messages'), countLocalTokens('first reply'));
});
test('a post-compaction call snapshots replacement history without pre-compaction or generated output', () => {
  const target = { totalTokens: 73, inputTokens: 70, outputTokens: 3, modelContextWindow: 1000,
    cumulativeTokens: 900, turnId: 'turn-after-compaction' };
  const a = createAnalyzer(target);
  a.push(row('response_item', { type: 'message', role: 'user', content: 'pre-compaction text' }));
  a.push(row('event_msg', { type: 'item_completed', turn_id: 'old-turn', item: { type: 'Reasoning', id: 'old-reasoning' } }));
  a.push(row('response_item', { type: 'reasoning', summary: 'old response' }));
  a.push(row('token_usage_record', { turn_id: 'old-turn', response_id: 'old-response', usage: {
    input_tokens: 60, output_tokens: 2, total_tokens: 62,
  } }));
  a.push(row('compacted', { retained_context: { incomplete: false }, replacement_history: [
    { type: 'message', role: 'user', content: 'retained after compaction' },
    { type: 'function_call', name: 'read_file', call_id: 'retained-call', arguments: '{"path":"a.txt"}' },
    { type: 'reasoning', summary: 'retained reasoning' },
  ] }));
  a.push(row('event_msg', { type: 'item_completed', turn_id: 'turn-after-compaction', item: { type: 'ContextCompaction', id: 'compact-done' } }));
  a.push(row('response_item', { type: 'reasoning', summary: 'new response output' }));
  const usage = { input_tokens: 70, output_tokens: 3, total_tokens: 73 };
  a.push(row('token_usage_record', { turn_id: 'turn-after-compaction', response_id: 'new-response', usage }));
  a.push(row('event_msg', { type: 'token_count', info: {
    model_context_window: 1000, last_token_usage: usage, total_token_usage: { total_tokens: 900 },
  } }));

  const result = a.finish().callSnapshot;
  const categories = new Map(result?.categories?.map(category => [category.category, category.tokens]));
  assert.equal(categories?.get('User messages'), countLocalTokens('retained after compaction'));
  assert.equal(categories?.get('Tool calls'), countLocalTokens('{"path":"a.txt"}'));
  assert.equal(categories?.get('Reasoning summaries'), countLocalTokens('retained reasoning'));
  assert.ok(!JSON.stringify(result?.categories).includes('pre-compaction text'));
  assert.ok(!JSON.stringify(result?.categories).includes('new response output'));
});
test('a malformed log before the sample suppresses categories until a complete replacement history', () => {
  const target = { totalTokens: 12, inputTokens: 10, outputTokens: 2, modelContextWindow: 100,
    cumulativeTokens: 300, turnId: 'turn-valid' };
  const a = createAnalyzer(target);
  a.push('{');
  a.push(row('response_item', { type: 'message', role: 'user', content: 'unknown preceding gap' }));
  a.push(row('event_msg', { type: 'item_completed', item: { type: 'Reasoning', id: 'unknown-gap' } }));
  a.push(row('response_item', { type: 'reasoning', summary: 'response' }));
  const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
  a.push(row('token_usage_record', { turn_id: 'turn-valid', response_id: 'first-response', usage }));
  a.push(row('event_msg', { type: 'token_count', info: {
    model_context_window: 100, last_token_usage: usage, total_token_usage: { total_tokens: 200 },
  } }));
  a.push(row('compacted', { retained_context: { incomplete: false }, replacement_history: [
    { type: 'message', role: 'user', content: 'known replacement input' },
  ] }));
  a.push(row('event_msg', { type: 'item_completed', turn_id: 'turn-valid', item: { type: 'Reasoning', id: 'valid-boundary' } }));
  a.push(row('response_item', { type: 'reasoning', summary: 'valid output' }));
  a.push(row('token_usage_record', { turn_id: 'turn-valid', response_id: 'second-response', usage }));
  a.push(row('event_msg', { type: 'token_count', info: {
    model_context_window: 100, last_token_usage: usage, total_token_usage: { total_tokens: 300 },
  } }));

  const result = a.finish().callSnapshot;
  assert.deepEqual(result?.categories, [{ category: 'User messages', tokens: countLocalTokens('known replacement input') }]);
});
test('uses replacement history even when the separate retained metadata is incomplete', () => {
  const target = { totalTokens: 12, inputTokens: 10, outputTokens: 2, modelContextWindow: 100, cumulativeTokens: 200 };
  const a = createAnalyzer(target);
  a.push(row('compacted', { retained_context: { incomplete: true }, replacement_history: [
    { type: 'message', role: 'user', content: 'partial replacement' },
  ] }));
  a.push(row('event_msg', { type: 'item_completed', item: { type: 'Reasoning' } }));
  a.push(row('response_item', { type: 'reasoning', summary: 'response' }));
  const usage = { total_tokens: 12, input_tokens: 10, output_tokens: 2 };
  a.push(row('token_usage_record', { usage, response_id: 'response-1' }));
  a.push(row('event_msg', { type: 'token_count', info: {
    model_context_window: 100, last_token_usage: usage, total_token_usage: { total_tokens: 200 },
  } }));
  assert.deepEqual(a.finish().callSnapshot?.categories, [{ category: 'User messages', tokens: countLocalTokens('partial replacement') }]);
});
test('a malformed gap cannot reuse a previous legacy snapshot with identical usage', () => {
  const a = createAnalyzer({ totalTokens: 10, modelContextWindow: 100, cumulativeTokens: 10 });
  const usage = row('event_msg', { type: 'token_count', info: {
    model_context_window: 100, last_token_usage: { total_tokens: 10, input_tokens: 9, output_tokens: 1 },
    total_token_usage: { total_tokens: 10 },
  } });
  a.push(row('response_item', { type: 'message', role: 'assistant', content: 'old response' }));
  a.push(usage);
  a.push('{');
  a.push(usage);
  assert.equal(a.finish().callSnapshot?.categories, undefined);
});
test('counts additional tools in Codex replacement history as tool definitions', () => {
  const a = createAnalyzer();
  const definition = { type: 'function', name: 'read_file', description: 'Read a local file' };
  a.push(row('compacted', { replacement_history: [
    { type: 'additional_tools', role: 'developer', tools: [definition] },
  ] }));
  const result = a.finish();
  assert.equal(result.entries[0].category, 'Tool definitions');
  assert.equal(result.entries[0].title, 'read_file');
  assert.equal(result.entries[0].tokens, countLocalTokens(JSON.stringify(definition)));
});
test('world-state catalogue mirrors are counted only once beside recorded instructions', () => {
  const a = createAnalyzer();
  const body = '### Available skills\n- debug: Find bugs (file: /debug/SKILL.md)\n';
  a.push(row('response_item', { type: 'message', role: 'developer', content: body }));
  a.push(row('world_state', { full: true, state: { host_skills: { body } } }));
  assert.equal(a.finish().entries.filter(e => e.category === 'Skills catalogue').length, 1);
  assert.equal(a.finish().entries.reduce((n, e) => n + e.characters, 0), body.length);
});
test('malformed logs, large histories and Unicode are bounded', () => {
  const a = createAnalyzer(); a.push('{');
  for (let i = 0; i < MAX_ENTRIES + 1; i++) a.push(row('response_item', { type: 'message', role: 'user', content: 'x'.repeat(2000) }));
  const r = a.finish();
  assert.equal(r.entries.length, MAX_ENTRIES);
  assert.equal(r.entries[0].preview.length, 1200);
  assert.ok(r.notices.some(n => n.includes('malformed')));
  assert.ok(r.notices.some(n => n.includes('1,500')));
  assert.equal(countLocalTokens('😀😀😀😀'), 4);
  assert.equal(countLocalTokens('Hello, world!'), 4);
  assert.equal(countLocalTokens('Привет, мир!'), 5);
  assert.ok(countLocalTokens('Transcript contains the literal marker <|endoftext|> here') > 0);
  assert.equal(r.localTokens.algorithm, 'o200k_base');
  assert.equal(r.localTokens.entries, MAX_ENTRIES + 1);
  assert.equal(r.localTokens.tokens, countLocalTokens('x'.repeat(2000)) * (MAX_ENTRIES + 1));
});

test('the original character estimate remains available for existing callers', () => {
  assert.equal(estimateTokens('😀😀😀😀'), 1);
});

test('image payloads are excluded while recorded text and ordinary structured tool output are retained', () => {
  const a = createAnalyzer();
  a.push(row('response_item', { type: 'message', role: 'user', content: [{ type: 'image', data: 'IMAGE_BASE64_SECRET' }] }));
  a.push(row('response_item', { type: 'message', role: 'user', content: [
    { type: 'custom_text', text: 'visible user text' }, { type: 'image', data: 'IMAGE_BASE64_SECRET' },
  ] }));
  a.push(row('response_item', { type: 'function_call_output', call_id: 'image', output: [{ type: 'input_image', image_url: 'IMAGE_BASE64_SECRET' }] }));
  a.push(row('response_item', { type: 'function_call_output', call_id: 'mixed', output: [
    { type: 'text', text: 'visible tool text' }, { type: 'image', data: 'IMAGE_BASE64_SECRET' },
  ] }));
  const structured = { ok: true, count: 3 };
  a.push(row('response_item', { type: 'function_call_output', call_id: 'json', output: structured }));

  const result = a.finish();
  assert.deepEqual(result.entries.map(entry => entry.preview).sort(), [
    'visible tool text', 'visible user text', JSON.stringify(structured),
  ]);
  assert.equal(result.localTokens.tokens, countLocalTokens(JSON.stringify(structured)) + countLocalTokens('visible tool text') + countLocalTokens('visible user text'));
  assert.ok(!JSON.stringify(result).includes('IMAGE_BASE64_SECRET'));
  assert.ok(result.notices.some(notice => notice.includes('Typed image, audio, and video payload bytes are excluded')));
});

test('loaded skills require returned frontmatter and an unambiguous skill read, and reset at compaction', () => {
  const body = '---\nname: debugging\ndescription: Find bugs\n---\nRead the failing path first.';
  assert.deepEqual(loadedSkillEvidence('cat /skills/debugging/SKILL.md', body), {name:'debugging',filePath:'/skills/debugging/SKILL.md'});
  assert.equal(loadedSkillEvidence('cat /skills/debugging/SKILL.md', 'file not found'), undefined);
  assert.equal(loadedSkillEvidence('echo hello', body), undefined);
  assert.equal(loadedSkillEvidence('cat /a/SKILL.md /b/SKILL.md', body), undefined);
  const a = createAnalyzer();
  a.push(row('response_item', {type:'function_call',name:'exec_command',call_id:'read',arguments:JSON.stringify({cmd:'cat /skills/debugging/SKILL.md'})}));
  a.push(row('response_item', {type:'function_call_output',call_id:'read',output:JSON.stringify({output:body})}));
  assert.equal(a.finish().entries.filter(e => e.loadedSkill).length, 1);
  a.push(row('compacted', {message:'Summary'}));
  assert.equal(a.finish().entries.filter(e => e.loadedSkill).length, 0);
});

test('skill evidence preserves quoted, escaped and structured paths containing spaces', () => {
  const filePath = '/workspace/My Project/.agents/skills/review/SKILL.md';
  const body = '---\nname: review\ndescription: Review code\n---\nBody';
  for (const call of [
    `cat "${filePath}"`, `cat '${filePath}'`, `cat ${filePath.replaceAll(' ', '\\ ')}`,
    JSON.stringify({ path: filePath }), JSON.stringify({ file_path: filePath }),
    JSON.stringify({ arguments: { filePath } }), JSON.stringify({ cmd: `cat "${filePath}"` }),
  ]) assert.deepEqual(loadedSkillEvidence(call, body), { name: 'review', filePath }, call);
  const windowsPath = 'C:\\My Project\\skills\\review\\SKILL.md';
  assert.deepEqual(loadedSkillEvidence(JSON.stringify({ path: windowsPath }), body), { name: 'review', filePath: windowsPath });
  assert.equal(loadedSkillEvidence(`cat "${filePath}" "/another project/SKILL.md"`, body), undefined);
  assert.equal(loadedSkillEvidence('cat /skills/NOT_A_SKILL.md', body), undefined);
});

test('skill evidence parses complete YAML frontmatter independently of field order', () => {
  const call = 'cat /skills/review/SKILL.md';
  for (const body of [
    '---\ndescription: Review code\nname: review\n---\nBody',
    'Tool output:\r\n---\r\ndescription: >\r\n  Review the code\r\nname: "review" # Skill name\r\n---\r\nBody',
  ]) assert.deepEqual(loadedSkillEvidence(call, body), { name: 'review', filePath: '/skills/review/SKILL.md' });
  for (const body of [
    '---\nname: review\ndescription: Review code',
    '---\nname: review\nname: duplicate\ndescription: Review code\n---\nBody',
    '---\nname: 123\ndescription: Review code\n---\nBody',
    '---\nname: review\n---\ndescription: Outside frontmatter',
  ]) assert.equal(loadedSkillEvidence(call, body), undefined, body);
});

test('user and assistant messages quoting a skill catalogue keep their original categories', () => {
  const body = 'Please explain this example:\n### Available skills\n- review: Review code (file: /skills/review/SKILL.md)\n';
  const a = createAnalyzer();
  a.push(row('response_item', { type: 'message', role: 'user', content: body }));
  a.push(row('response_item', { type: 'message', role: 'assistant', content: body }));
  assert.deepEqual(a.finish().entries.map(e => [e.category, e.preview]), [['User messages', body], ['Assistant messages', body]]);
  const inline = createAnalyzer();
  inline.push(row('response_item', { type: 'message', role: 'developer', content: 'A literal header: ### Available skills' }));
  assert.equal(inline.finish().entries[0].title, 'developer message');
});

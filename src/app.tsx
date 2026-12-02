import { useEffect, useMemo, useState } from 'react';
import { definePluginApp, useRpc } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './contract';
import type { z } from 'zod';
import './app.css';

type Report = z.infer<typeof rpcContract.inspect.output>;
type Source = 'window' | 'codex' | 'shared';
const number = (n: number) => n.toLocaleString();

function ContextWindow({ report }: { report: Report | null }) {
  if (!report) return <section className="ch-window-card" aria-label="Context window"><p role="status">Reading current context…</p></section>;
  const snapshot = report.callSnapshot;
  const usage = snapshot?.usage;
  const windowUsage = report.usage;
  const categories = snapshot?.categories ?? [];
  const inputTokens = usage?.inputTokens;
  const categoryTotal = categories.reduce((sum, group) => sum + group.tokens, 0);
  const difference = inputTokens === undefined ? null : inputTokens - categoryTotal;
  const canShowRemainder = difference !== null && difference > 0;
  const unmatchedTokens = canShowRemainder ? difference ?? 0 : 0;
  const estimateBase = difference !== null && difference >= 0 ? inputTokens ?? 0 : categoryTotal;
  const total = usage?.totalTokens ?? windowUsage?.usedTokens;
  const capacity = usage?.modelContextWindow ?? windowUsage?.modelContextWindow;
  const timestamp = usage?.timestamp ? new Date(usage.timestamp) : null;

  if (total === undefined || capacity === undefined) {
    return <section className="ch-window-card" aria-label="Context window">
      <div className="ch-section-heading"><h2>Context window</h2></div>
      <p className="ch-muted">BB has not recorded a context-window measurement for this thread yet.</p>
    </section>;
  }

  return <section className="ch-window-card" aria-label="Context window">
    <div className="ch-window-heading">
      <div><div className="ch-eyebrow">{usage ? 'Context window · latest Codex request' : windowUsage?.estimated ? 'BB estimate' : 'BB recorded window'}</div><div className="ch-window-total">{number(total)}<span> / {number(capacity)} tokens</span></div></div>
      {timestamp && !Number.isNaN(timestamp.getTime()) && <time className="ch-muted" dateTime={timestamp.toISOString()}>{timestamp.toLocaleString()}</time>}
    </div>
    {usage ? <>
      <div className="ch-window-stats">
        <div><span>Input</span><strong>{number(usage.inputTokens)}</strong></div>
        <div><span>Output</span><strong>{number(usage.outputTokens)}</strong></div>
      </div>
      {(usage.cachedInputTokens !== undefined || usage.reasoningOutputTokens !== undefined) && <details className="ch-usage-details">
        <summary>More token details</summary>
        {usage.cachedInputTokens !== undefined && <span>Cached input {number(usage.cachedInputTokens)} (included in input)</span>}
        {usage.reasoningOutputTokens !== undefined && <span>Reasoning output {number(usage.reasoningOutputTokens)} (included in output)</span>}
      </details>}
      {windowUsage && windowUsage.usedTokens !== usage.totalTokens && <p className="ch-muted">BB’s context meter last recorded {number(windowUsage.usedTokens)} tokens.</p>}
      {categories.length > 0 ? <>
        <div className="ch-section-heading ch-window-breakdown-heading"><h3>Estimated input contents</h3><span className="ch-muted">{number(categoryTotal)} text tokens</span></div>
        {difference !== null && difference < 0 && <p className="ch-window-warning">The saved-text estimate exceeds the reported input by {number(-difference)} tokens. These categories cannot be treated as parts of the request total.</p>}
        <div className="ch-categories ch-window-categories">
          {categories.map(group => <div key={group.category} className="ch-window-category">
            <span className="ch-category-line"><strong><span className="ch-category-dot" />{group.category}</strong><span>{number(group.tokens)}</span></span>
            <span className="ch-bar"><span style={{ width: `${estimateBase ? group.tokens / estimateBase * 100 : 0}%` }} /></span>
            <span className="ch-muted">{estimateBase ? Math.round(group.tokens / estimateBase * 100) : 0}% of {difference !== null && difference >= 0 ? 'reported input (local estimate)' : 'saved-text estimate'}</span>
          </div>)}
          {canShowRemainder && <div className="ch-window-category ch-unattributed">
            <span className="ch-category-line"><strong><span className="ch-category-dot" />Unmatched input (estimate)</strong><span>{number(unmatchedTokens)}</span></span>
            <span className="ch-bar"><span style={{ width: `${inputTokens ? unmatchedTokens / inputTokens * 100 : 0}%` }} /></span>
            <span className="ch-muted">Reported input minus identifiable text. Images, encrypted summaries and request formatting have no individual token counts here.</span>
          </div>}
        </div>
      </> : <p className="ch-muted">No category estimates are available for this request.</p>}
      {!categories.length && report.notices.length > 0 && <details className="ch-window-coverage"><summary>Why the breakdown is unavailable</summary><ul>{report.notices.map((notice, index) => <li key={`${index}-${notice}`}>{notice}</li>)}</ul></details>}
    </> : <>
      <p className="ch-window-note">Input and output details are not available.</p>
      <p className="ch-muted">Select a saved log to inspect locally recorded text and available skills.</p>
    </>}
  </section>;
}

export function ContextHealth({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [source, setSource] = useState<Source>('window');
  const [view, setView] = useState<'content' | 'skills' | 'loaded'>('content');
  const [skillQuery, setSkillQuery] = useState('');
  const [report, setReport] = useState<Report | null>(null);
  const [windowReport, setWindowReport] = useState<Report | null>(null);
  const [provider, setProvider] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [entrySort, setEntrySort] = useState('largest');
  const [entryLimit, setEntryLimit] = useState(25);
  const [category, setCategory] = useState<string | null>(null);
  useEffect(() => {
    setReport(null); setWindowReport(null); setProvider(null); setError(null); setCategory(null); setQuery(''); setSource('window'); setSkillQuery(''); setView('content');
  }, [threadId]);
  useEffect(() => {
    let disposed = false, pending = false, timer: ReturnType<typeof setInterval> | undefined;
    async function refresh() {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true; setBusy(true);
      try {
        const result = await rpc.call('inspect', { threadId, source });
        if (!disposed) {
          setReport(result);
          setProvider(result.provider);
          if (source === 'window') setWindowReport(result);
          setError(null);
        }
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        pending = false;
        if (!disposed) setBusy(false);
      }
    }
    void refresh();
    if (source !== 'window') timer = setInterval(() => void refresh(), 30_000);
    document.addEventListener('visibilitychange', refresh);
    return () => { disposed = true; if (timer) clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [rpc, threadId, revision, source]);
  const categories = useMemo(() => report?.localTokens.categories ?? [], [report]);
  const total = report?.localTokens.tokens ?? 0;
  const logName = source === 'codex' ? 'Codex session log' : 'BB activity log';
  const hasLocalCount = report !== null && (report.source !== null || report.localTokens.entries > 0);
  const filtered = (report?.entries ?? []).filter(e => (!category || e.category === category) && `${e.title} ${e.category} ${e.preview}`.toLowerCase().includes(query.toLowerCase()));
  filtered.sort((a, b) => entrySort === 'name' ? a.title.localeCompare(b.title) : entrySort === 'smallest' ? a.tokens - b.tokens : b.tokens - a.tokens);
  const visibleEntries = filtered.slice(0, entryLimit);
  const filteredTokens = filtered.reduce((sum, entry) => sum + entry.tokens, 0);
  useEffect(() => { setEntryLimit(25); }, [query, category, entrySort, source, threadId]);
  const loadedSkills = [...new Map((report?.entries ?? []).filter(e => e.loadedSkill).map(e => [e.loadedSkill!.filePath, e])).values()];
  const matchingSkills = (report?.skills ?? []).filter(s => `${s.name} ${s.description ?? ''} ${s.pluginId ?? ''}`.toLowerCase().includes(skillQuery.toLowerCase()));
  return <section className="context-health" aria-label="Context Health">
    <header className="ch-toolbar">
      {provider && <label className="ch-source-picker">Data source
        <select aria-label="Context data source" value={source} onChange={e => { setSource(e.target.value as Source); setCategory(null); setQuery(''); setReport(null); setError(null); }}>
          <option value="window">Current context</option>
          <option value="shared">BB activity log</option>
          {provider === 'codex' && <option value="codex">Codex session log</option>}
        </select>
      </label>}
      <button onClick={() => setRevision(r => r + 1)} disabled={busy} aria-label="Refresh context health"><span aria-hidden="true" className={busy ? 'ch-refreshing' : ''}>↻</span> {busy ? 'Refreshing…' : 'Refresh'}</button>
    </header>
    {error && <p role="alert" className="ch-error">{error} {report && 'Showing the last successful snapshot.'}</p>}
    {!report && !error && source !== 'window' && <p role="status">Reading saved log…</p>}
    <ContextWindow report={windowReport ?? (source === 'window' ? report : null)} />
    {report && source !== 'window' && <details className="ch-log-analysis">
      <summary>Analyse saved log text</summary>
      <div className="ch-meter-card">
      <div className="ch-eyebrow">Text tokens in the {logName}</div>
      <div className="ch-metric">{hasLocalCount ? number(total) : 'Unavailable'}
        {hasLocalCount && <span>{number(report.localTokens.entries)} entries · {number(report.localTokens.characters)} characters</span>}
      </div>
      <p className="ch-muted">{!hasLocalCount ? 'No readable log was found for this view.' : source === 'codex'
        ? 'Includes recorded instructions, tool definitions and conversation history when available.'
        : 'Counts messages and tool activity saved in the BB timeline.'}</p>
      </div>
    </details>}
    {report && source !== 'window' && <>
      <nav className="ch-view-switch" aria-label="Context views">
        <button aria-pressed={view === 'content'} onClick={() => setView('content')}>Recorded content <span>{number(report.localTokens.entries)}</span></button>
        <button aria-pressed={view === 'skills'} onClick={() => setView('skills')}>Available skills <span>{report.skills.length}</span></button>
        <button aria-pressed={view === 'loaded'} onClick={() => setView('loaded')}>Loaded skills <span>{loadedSkills.length}</span></button>
      </nav>
      {view === 'content' ? <>
      <div className="ch-section-heading"><h2>Recorded content</h2></div>
      {categories.length > 0 ? <>
        <div className="ch-categories">
          {categories.map(group => <button key={group.category} className="ch-category" aria-pressed={category === group.category} onClick={() => setCategory(category === group.category ? null : group.category)}>
            <span className="ch-category-line"><strong><span className="ch-category-dot" />{group.category}</strong><span>{number(group.tokens)}</span></span>
            <span className="ch-bar"><span style={{ width: `${total ? group.tokens / total * 100 : 0}%` }} /></span>
            <span className="ch-muted">{number(group.entries)} {group.entries === 1 ? 'entry' : 'entries'} · {total ? Math.round(group.tokens / total * 100) : 0}% of local text count</span>
          </button>)}
        </div>
        <section className="ch-entry-browser" aria-label="Context entries">
          <div className="ch-section-heading"><h2>{category ?? 'All entries'}</h2><span className="ch-badge">{number(filtered.length)}</span></div>
          <div className="ch-entry-controls">
            <input type="search" aria-label="Search context entries" placeholder="Search titles, categories or previews…" value={query} onChange={e => setQuery(e.target.value)} />
            <select aria-label="Sort context entries" value={entrySort} onChange={e => setEntrySort(e.target.value)}>
              <option value="largest">Largest first</option><option value="smallest">Smallest first</option><option value="name">Name A–Z</option>
            </select>
          </div>
          <div className="ch-entry-summary">
            <span className="ch-muted" role="status">{number(visibleEntries.length)} of {number(filtered.length)} shown · {number(filteredTokens)} tokens</span>
            {(category || query) && <button onClick={() => { setCategory(null); setQuery(''); }}>Clear filters</button>}
          </div>
          <div className="ch-entries ch-content-entries">
            {visibleEntries.map(entry => <details key={entry.id}>
              <summary>
                <span className="ch-entry-title"><strong title={entry.title}>{entry.title}</strong><small className="ch-entry-category">{entry.category}</small><span className="ch-entry-snippet">{entry.preview.replace(/\s+/g, ' ').trim() || 'No text preview available.'}</span></span>
                <span className="ch-entry-size"><b>{number(entry.tokens)}</b><small>tokens</small></span>
              </summary>
              <div className="ch-entry-body">
                <div className="ch-entry-facts"><span>{number(entry.characters)} characters</span><span>{total ? (entry.tokens / total * 100).toFixed(1) : '0'}% of local text count</span></div>
                <pre tabIndex={0} aria-label={`Text preview: ${entry.title}`}>{entry.preview || 'No text preview available.'}</pre>
                {entry.characters > Array.from(entry.preview).length && <p className="ch-muted">Showing the first 1,200 characters. The token count covers the full recorded entry.</p>}
              </div>
            </details>)}
          </div>
          {filtered.length === 0 && <div role="status" className="ch-empty"><strong>No matching entries</strong><p>Try a shorter search or clear the category filter.</p><button onClick={() => { setCategory(null); setQuery(''); }}>Reset search</button></div>}
          {filtered.length > entryLimit && <button className="ch-load-more" onClick={() => setEntryLimit(limit => limit + 25)}>Show {Math.min(25, filtered.length - entryLimit)} more <span>({number(filtered.length - entryLimit)} remaining)</span></button>}
        </section>
      </> : <p className="ch-empty">No recorded text is available in this inspection window.</p>}
      </> : view === 'loaded' ? <>
      <div className="ch-section-heading"><h2>Loaded skills</h2><span className="ch-muted">{loadedSkills.length}</span></div>
      <p className="ch-muted">Skill contents observed in recorded tool results. This does not guarantee they remain in the current context. The text is already included in the local total.</p>
      <div className="ch-entries">{loadedSkills.map(entry => <details key={entry.loadedSkill!.filePath}><summary><span className="ch-entry-title">{entry.loadedSkill!.name}<small>Read observed · {number(entry.tokens)} result tokens</small></span></summary><div className="ch-entry-body"><p className="ch-source">{entry.loadedSkill!.filePath}</p><pre>{entry.preview}</pre></div></details>)}</div>
      {!loadedSkills.length && <p role="status" className="ch-empty">No skill loads could be verified in this inspection window.{report.provider === 'codex' && source === 'shared' ? ' The Codex session log may contain additional reads.' : ''}</p>}
      </> : <>
      <div className="ch-section-heading"><h2>Available skills</h2><span className="ch-muted">{report.skills.length}</span></div>
      <p className="ch-muted">Current inventory. Availability does not mean a skill is loaded; excluded from local text totals.</p>
      <input type="search" aria-label="Search available skills" placeholder="Search skills and plugins…" value={skillQuery} onChange={e => setSkillQuery(e.target.value)} />
      <div className="ch-entries">{matchingSkills.map(s => <details key={s.id}><summary><span className="ch-entry-title">{s.name}<small>{s.pluginId || s.scope} · available</small></span></summary><div className="ch-entry-body"><p>{s.description || 'No description available.'}</p><p className="ch-source">{s.filePath}</p></div></details>)}</div>
      {matchingSkills.length === 0 && <p role="status" className="ch-empty">{skillQuery ? 'No skills match this search.' : 'No skills are available in this inventory.'}</p>}
      </>}
      <details className="ch-coverage"><summary>Data coverage &amp; accuracy</summary><ul>{report.notices.map(n => <li key={n}>{n}</li>)}</ul>{report.source && <p className="ch-source">Source: {report.source}</p>}</details>
      {!report.entries.length && report.notices.map(n => <p className="ch-muted" key={n}>{n}</p>)}
      <p className="ch-muted ch-updated">Updated {new Date(report.updatedAt).toLocaleTimeString()} · refresh manually to inspect new activity</p>
    </>}
  </section>;
}
export default definePluginApp(app => {
  app.slots.threadPanelAction({ id: 'context-health', title: 'Context Health', component: ContextHealth });
});

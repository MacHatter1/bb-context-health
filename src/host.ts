import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import { open, opendir, readdir, lstat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import * as zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { hostContract } from './contract.ts';
import { createAnalyzer } from './analyze.ts';

const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_FALLBACK_ENTRIES = 5000;

function sessionTimestamp(sessionId: string): number | null {
  const compactId = sessionId.replaceAll('-', '').toLowerCase();
  // UUIDv7 stores its creation time in the first 48 bits, matching Codex's dated rollout folders.
  if (compactId.length !== 32 || compactId[12] !== '7') return null;
  const timestamp = Number.parseInt(compactId.slice(0, 12), 16);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function dateKey(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day));
  return [
    date.getUTCFullYear().toString().padStart(4, '0'),
    (date.getUTCMonth() + 1).toString().padStart(2, '0'),
    date.getUTCDate().toString().padStart(2, '0'),
  ].join('/');
}

function sessionDateKeys(timestamp: number): string[] {
  const date = new Date(timestamp);
  const days = new Set<string>();
  for (const offset of [-1, 0, 1]) {
    days.add(dateKey(date.getFullYear(), date.getMonth() + 1, date.getDate() + offset));
    days.add(dateKey(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate() + offset));
  }
  return [...days];
}

function timestampName(date: Date, utc: boolean): string {
  const part = (local: number, universal: number) => (utc ? universal : local).toString().padStart(2, '0');
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  return [
    year,
    '-',
    part(date.getMonth() + 1, date.getUTCMonth() + 1),
    '-',
    part(date.getDate(), date.getUTCDate()),
    'T',
    part(date.getHours(), date.getUTCHours()),
    '-',
    part(date.getMinutes(), date.getUTCMinutes()),
    '-',
    part(date.getSeconds(), date.getUTCSeconds()),
  ].join('');
}

async function findSession(home: string, sessionId: string, signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted();
  const timestamp = sessionTimestamp(sessionId);
  const normalizedId = sessionId.toLowerCase();
  if (timestamp !== null) {
    const sessionRoot = join(home, 'sessions');
    for (const day of sessionDateKeys(timestamp)) {
      signal.throwIfAborted();
      let files;
      try {
        files = await readdir(join(sessionRoot, ...day.split('/')), { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const suffixes = [`-${normalizedId}.jsonl`, `-${normalizedId}.jsonl.zst`];
      for (const suffix of suffixes) {
        const match = files.find(file => file.isFile() && file.name.startsWith('rollout-') && file.name.toLowerCase().endsWith(suffix));
        if (match) return join(sessionRoot, ...day.split('/'), match.name);
      }
    }

    const archivedRoot = join(home, 'archived_sessions');
    for (const secondOffset of [-1000, 0, 1000]) {
      const date = new Date(timestamp + secondOffset);
      for (const stamp of new Set([timestampName(date, false), timestampName(date, true)])) {
        signal.throwIfAborted();
        for (const extension of ['.jsonl', '.jsonl.zst']) {
          const candidate = join(archivedRoot, `rollout-${stamp}-${normalizedId}${extension}`);
          try {
            const metadata = await lstat(candidate);
            if (metadata.isFile()) return candidate;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
          }
        }
      }
    }
  }

  return findSessionByBoundedFallback(join(home, 'sessions'), join(home, 'archived_sessions'), normalizedId, signal);
}

async function findSessionByBoundedFallback(sessionsRoot: string, archivedRoot: string, sessionId: string, signal: AbortSignal): Promise<string | null> {
  let visited = 0;
  async function walk(path: string, depth: number): Promise<string | null> {
    signal.throwIfAborted();
    if (++visited > MAX_FALLBACK_ENTRIES) throw new Error('Fallback session search exceeded 5,000 directories.');
    let files;
    try {
      files = await readdir(path, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    for (const file of files) {
      if (file.isFile() && file.name.startsWith('rollout-') && file.name.toLowerCase().endsWith(`-${sessionId}.jsonl`)) {
        return join(path, file.name);
      }
      if (file.isFile() && file.name.startsWith('rollout-') && file.name.toLowerCase().endsWith(`-${sessionId}.jsonl.zst`)) {
        return join(path, file.name);
      }
      if (depth < 3 && file.isDirectory() && /^\d{2,4}$/.test(file.name)) {
        const match = await walk(join(path, file.name), depth + 1);
        if (match) return match;
      }
    }
    return null;
  }

  const datedMatch = await walk(sessionsRoot, 0);
  if (datedMatch) return datedMatch;

  let visitedArchived = 0;
  let directory;
  try {
    directory = await opendir(archivedRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  for await (const file of directory) {
    signal.throwIfAborted();
    if (++visitedArchived > MAX_FALLBACK_ENTRIES) throw new Error('Archived session search exceeded 5,000 files.');
    if (file.isFile() && file.name.startsWith('rollout-')
      && (file.name.toLowerCase().endsWith(`-${sessionId}.jsonl`) || file.name.toLowerCase().endsWith(`-${sessionId}.jsonl.zst`))) {
      return join(archivedRoot, file.name);
    }
  }
  return null;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async inspect({ sessionId, codexHome, target }, { signal }) {
      const home = codexHome || process.env.CODEX_HOME || join(homedir(), '.codex');
      if (!isAbsolute(home)) throw new Error('Codex home must be an absolute path on the thread host.');
      const path = await findSession(home, sessionId, signal);
      if (!path) return { entries: [], source: null, compacted: false, notices: ['No matching local Codex session log was found. The bounded date lookup and fallback search did not locate the session.'] };
      const file = await open(path, 'r');
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error('The matching Codex session log is not a regular file.');
        if (stat.size > MAX_SESSION_BYTES) throw new Error('Session log exceeds the 64 MiB inspection limit.');
        const analyzer = createAnalyzer(target);
        if (path.endsWith('.zst')) await analyzeZstdSnapshot(file, stat.size, analyzer, signal);
        else await analyzePlainSnapshot(file, stat.size, analyzer, signal);
        const result = analyzer.finish();
        if (target) {
          return { entries: [], notices: [], source: path, compacted: result.compacted, callSnapshot: result.callSnapshot };
        }
        return { ...result, source: path };
      } finally {
        await file.close();
      }
    },
  },
});

async function analyzePlainSnapshot(file: FileHandle, size: number, analyzer: ReturnType<typeof createAnalyzer>, signal: AbortSignal): Promise<void> {
  if (size === 0) return;
  const snapshot = file.createReadStream({ start: 0, end: size - 1, autoClose: false });
  await analyzeLines(snapshot, analyzer, signal);
}

async function analyzeZstdSnapshot(file: FileHandle, size: number, analyzer: ReturnType<typeof createAnalyzer>, signal: AbortSignal): Promise<void> {
  if (size === 0) return;
  if (typeof zlib.createZstdDecompress !== 'function') throw new Error('Reading compressed Codex sessions requires Node.js with Zstandard support.');
  const snapshot = file.createReadStream({ start: 0, end: size - 1, autoClose: false });
  const decompressor = zlib.createZstdDecompress();
  const completed = pipeline(snapshot, decompressor, { signal });
  try {
    await analyzeLines(decompressor, analyzer, signal);
    await completed;
  } catch (error) {
    await completed.catch(() => undefined);
    throw error;
  } finally {
    snapshot.destroy();
    decompressor.destroy();
  }
}

async function analyzeLines(source: AsyncIterable<Uint8Array>, analyzer: ReturnType<typeof createAnalyzer>, signal: AbortSignal): Promise<void> {
  const decoder = new StringDecoder('utf8');
  let remainder = '';
  let totalBytes = 0;
  const consume = (text: string) => {
    const lines = (remainder + text).split('\n');
    remainder = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) analyzer.push(line);
    }
  };

  for await (const chunk of source) {
    signal.throwIfAborted();
    totalBytes += chunk.byteLength;
    if (totalBytes > MAX_SESSION_BYTES) throw new Error('Decompressed session log exceeds the 64 MiB inspection limit.');
    consume(decoder.write(Buffer.from(chunk)));
  }
  consume(decoder.end());
  if (remainder.trim()) analyzer.push(remainder);
}

/** Pure UTF-8 slicing and full-frame budgeting. Integration supplies the exact wire encoder. */
export const DEFAULT_MAX_WIRE_BYTES = 3500;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export type ReadMode = 'lines' | 'bytes';
export interface SliceOptions {
  mode?: ReadMode;
  start_line?: number;
  end_line?: number;
  around_line?: number;
  tail_lines?: number;
  byte_offset?: number;
  max_bytes?: number;
  /** Optional window size for around_line. */
  window_lines?: number;
  offset?: number;
  limit?: number;
  offset_line?: number;
  max_lines?: number;
  max_chars?: number;
}
export interface WireBudget<T> {
  maxWireBytes: number;
  /** Serialize the COMPLETE outgoing frame, including the Slack envelope. */
  serialize: (result: T) => string;
}
export interface TextPage {
  mode: ReadMode;
  total_lines: number;
  total_bytes: number;
  returned_start_line: number | null;
  returned_end_line: number | null;
  lines_above: number;
  lines_below: number;
  has_more: boolean;
  next_line: number | null;
  next_byte_offset: number | null;
  truncated_line: boolean;
  start_byte: number;
  end_byte_exclusive: number;
  content_bytes: number;
  window_end_line: number | null;
  /** Lines mode: prefix each fragment with '<line> | '. Bytes mode: exact source bytes decoded as UTF-8. */
  content: string;
}
export class WireBudgetError extends Error {
  constructor(message: string) { super(message); this.name = 'WireBudgetError'; }
}
export function utf8Length(text: string): number { return encoder.encode(text).length; }
export function wireBytes<T>(budget: WireBudget<T>, value: T): number {
  const n = budget.maxWireBytes;
  if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError('maxWireBytes must be a positive safe integer');
  return utf8Length(budget.serialize(value));
}
export function assertWireBudget<T>(budget: WireBudget<T>, value: T): void {
  const size = wireBytes(budget, value);
  if (size > budget.maxWireBytes) throw new WireBudgetError(`Serialized response ${size} exceeds ${budget.maxWireBytes} bytes`);
}
const fit = <T>(b: WireBudget<T>, v: T) => wireBytes(b, v) <= b.maxWireBytes;
function integer(n: number, name: string, min: number): number {
  if (!Number.isSafeInteger(n) || n < min) throw new RangeError(`${name} must be an integer >= ${min}`);
  return n;
}
function alias(primary: number | undefined, legacy: number | undefined, name: string): number | undefined {
  if (primary !== undefined && legacy !== undefined && primary !== legacy) throw new RangeError(`Conflicting ${name} aliases`);
  return primary ?? legacy;
}
/** Read primitives must never enter the dynamic-output materializer. */
export const NON_SPILLABLE_OPS = new Set(['fs.read', 'fs.read_many', 'fs.grep', 'fs.grep_context', 'blob.read', 'blob.grep', 'blob.stat', 'blob.info']);
export class TextSource {
  readonly bytes: Uint8Array;
  readonly lineStarts: number[];
  constructor(input: string | Uint8Array) {
    this.bytes = typeof input === 'string' ? encoder.encode(input) : input.slice();
    // Reject invalid UTF-8 rather than replace bytes and invalidate checksums.
    decoder.decode(this.bytes);
    this.lineStarts = this.bytes.length ? [0] : [];
    for (let i = 0; i < this.bytes.length; i++) if (this.bytes[i] === 10 && i + 1 < this.bytes.length) this.lineStarts.push(i + 1);
  }
  get totalLines(): number { return this.lineStarts.length; }
  get totalBytes(): number { return this.bytes.length; }
  lineAt(pos: number): number {
    if (!this.totalLines) return 0;
    if (pos >= this.totalBytes) return this.totalLines + 1;
    let lo = 0, hi = this.lineStarts.length;
    while (lo + 1 < hi) { const mid = Math.floor((lo + hi) / 2); if (this.lineStarts[mid]! <= pos) lo = mid; else hi = mid; }
    return lo + 1;
  }
  lineStart(line: number): number { return line > this.totalLines ? this.totalBytes : this.lineStarts[line - 1]!; }
  boundary(pos: number): boolean { return pos === this.totalBytes || (this.bytes[pos]! & 0xc0) !== 0x80; }
  floorBoundary(pos: number): number { while (pos > 0 && !this.boundary(pos)) pos--; return pos; }
  ceilBoundary(pos: number): number { while (pos < this.totalBytes && !this.boundary(pos)) pos++; return pos; }
  decode(start: number, end: number): string { return decoder.decode(this.bytes.subarray(start, end)); }
  numbered(start: number, end: number): string {
    let cursor = start, result = '';
    while (cursor < end) {
      const line = this.lineAt(cursor), stop = Math.min(end, this.lineStart(line + 1));
      result += `${line} | ${this.decode(cursor, stop)}`;
      cursor = stop;
    }
    return result;
  }
}
/** Removes only the synthetic leading prefix from each returned line fragment. */
export function rawPageContent(page: TextPage): string {
  return page.mode === 'lines' ? page.content.replace(/(^|\n)[0-9]+ \| /g, '$1') : page.content;
}
interface Window { start: number; end: number; mode: ReadMode; maxRaw: number; endLine: number | null; }
function getWindow(source: TextSource, options: SliceOptions, cap: number): Window {
  const mode = options.mode ?? 'lines';
  if (mode !== 'lines' && mode !== 'bytes') throw new RangeError('invalid mode');
  const offset = alias(options.offset_line, options.offset, 'offset');
  const startLine = alias(options.start_line, offset, 'start_line');
  const lineCount = alias(options.max_lines, options.limit, 'limit');
  const requestedMax = alias(options.max_bytes, options.max_chars, 'max_bytes');
  const maxRaw = Math.min(cap, integer(requestedMax ?? cap, 'max_bytes', 1));
  const byteOffset = integer(options.byte_offset ?? 0, 'byte_offset', 0);
  if (mode === 'bytes') {
    if (startLine !== undefined || options.end_line !== undefined || lineCount !== undefined || options.around_line !== undefined || options.tail_lines !== undefined || options.window_lines !== undefined) throw new RangeError('bytes mode uses an absolute byte_offset, not a line window');
    if (byteOffset > source.totalBytes || !source.boundary(byteOffset)) throw new RangeError('byte_offset must be a UTF-8 boundary in the source');
    return { start: byteOffset, end: source.totalBytes, mode, maxRaw, endLine: null };
  }
  const total = source.totalLines;
  const hasAround = options.around_line !== undefined, hasTail = options.tail_lines !== undefined;
  if ((hasAround && hasTail) || ((hasAround || hasTail) && (startLine !== undefined || options.end_line !== undefined || byteOffset !== 0))) throw new RangeError('choose one line window selector');
  if (options.window_lines !== undefined && !hasAround) throw new RangeError('window_lines requires around_line');
  let start = integer(startLine ?? 1, 'start_line', 1);
  let end = options.end_line === undefined ? total : integer(options.end_line, 'end_line', 1);
  if (lineCount !== undefined) integer(lineCount, 'limit', 1);
  if (options.end_line !== undefined && lineCount !== undefined) throw new RangeError('end_line and limit are mutually exclusive');
  if (hasAround) {
    const around = integer(options.around_line!, 'around_line', 1);
    if (around > total) throw new RangeError('around_line outside file');
    const count = integer(options.window_lines ?? lineCount ?? 60, 'window_lines', 1);
    start = Math.max(1, Math.min(around - Math.floor(count / 6), Math.max(1, total - count + 1)));
    end = Math.min(total, start + count - 1);
  } else if (hasTail) {
    if (lineCount !== undefined) throw new RangeError('tail_lines and limit are mutually exclusive');
    start = Math.max(1, total - integer(options.tail_lines!, 'tail_lines', 1) + 1);
  } else if (lineCount !== undefined) end = Math.min(total, start + lineCount - 1);
  if (start > total + 1) throw new RangeError('start_line outside file');
  end = Math.min(end, total);
  if (end < start && !(start === total + 1 && end === total)) throw new RangeError('end_line precedes start_line');
  const lineStart = source.lineStart(start), lineEnd = source.lineStart(start + 1);
  if ((byteOffset > 0 && lineStart + byteOffset >= lineEnd) || !source.boundary(lineStart + byteOffset)) throw new RangeError('byte_offset must be a UTF-8 boundary within start_line');
  return { start: lineStart + byteOffset, end: source.lineStart(end + 1), mode, maxRaw, endLine: end };
}
function pageAt(s: TextSource, w: Window, end: number): TextPage {
  const empty = end === w.start;
  const first = empty ? null : s.lineAt(w.start), last = empty ? null : s.lineAt(end - 1);
  const hasMore = end < w.end;
  const next = hasMore ? s.lineAt(end) : null;
  const startLine = s.lineAt(w.start);
  const startsMidLine = w.start < s.totalBytes && w.start !== s.lineStart(startLine);
  const endsMidLine = end < s.totalBytes && end !== s.lineStart(s.lineAt(end));
  return {
    mode: w.mode, total_lines: s.totalLines, total_bytes: s.totalBytes,
    returned_start_line: first, returned_end_line: last,
    lines_above: first === null ? Math.max(0, Math.min(s.totalLines, startLine - 1)) : first - 1,
    lines_below: last === null ? Math.max(0, s.totalLines - startLine + 1) : s.totalLines - last,
    has_more: hasMore, next_line: next,
    next_byte_offset: hasMore ? (w.mode === 'bytes' ? end : end - s.lineStart(next!)) : null,
    truncated_line: !empty && (startsMidLine || endsMidLine),
    start_byte: w.start, end_byte_exclusive: end, content_bytes: end - w.start, window_end_line: w.endLine,
    content: w.mode === 'lines' ? s.numbered(w.start, end) : s.decode(w.start, end),
  };
}
/** Bounded by the actual final frame. Every non-EOF success advances a valid UTF-8 cursor. */
export function sliceText(s: TextSource, options: SliceOptions, budget: WireBudget<TextPage>): TextPage {
  const w = getWindow(s, options, budget.maxWireBytes);
  if (w.start === w.end) { const p = pageAt(s, w, w.end); assertWireBudget(budget, p); return p; }
  const high = s.floorBoundary(Math.min(w.end, w.start + w.maxRaw));
  const firstEnd = s.ceilBoundary(w.start + 1);
  if (firstEnd > high) throw new WireBudgetError('Not enough payload budget for one UTF-8 character');
  const maximal = pageAt(s, w, high);
  if (fit(budget, maximal)) return maximal;
  let best = pageAt(s, w, firstEnd);
  if (!fit(budget, best)) throw new WireBudgetError('Frame overhead leaves no space for one UTF-8 character');
  let lo = firstEnd + 1, hi = high - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2), boundary = s.floorBoundary(mid);
    const candidate = pageAt(s, w, boundary);
    if (fit(budget, candidate)) { if (candidate.end_byte_exclusive > best.end_byte_exclusive) best = candidate; lo = mid + 1; }
    else hi = mid - 1;
  }
  assertWireBudget(budget, best);
  if (best.end_byte_exclusive <= w.start) throw new WireBudgetError('Paginator made no progress');
  return best;
}
export type ReadManyInput = { path: string; source: TextSource; options?: SliceOptions };
export type ReadManyEntry = ({ path: string; status: 'ok' } & TextPage) | { path: string; status: 'deferred'; total_lines: number; total_bytes: number };
export type ReadManyResult = { files: ReadManyEntry[] };
export function sliceMany(inputs: readonly ReadManyInput[], budget: WireBudget<ReadManyResult>): ReadManyResult {
  if (inputs.length > 20) throw new RangeError('at most 20 files');
  const result: ReadManyResult = { files: inputs.map(({ path, source }) => ({ path, status: 'deferred', total_lines: source.totalLines, total_bytes: source.totalBytes })) };
  assertWireBudget(budget, result); // metadata must fit before any file is packed
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i]!;
    try {
      const page = sliceText(input.source, input.options ?? {}, {
        maxWireBytes: budget.maxWireBytes,
        serialize: p => budget.serialize({ files: result.files.map((f, j) => j === i ? { path: input.path, status: 'ok', ...p } : f) }),
      });
      result.files[i] = { path: input.path, status: 'ok', ...page };
    } catch (e) { if (e instanceof WireBudgetError) break; throw e; }
  }
  assertWireBudget(budget, result);
  return result;
}
export interface GrepOptions { pattern: string; context_lines?: number; max_matches?: number; start_line?: number; ignore_case?: boolean; }
export interface GrepHit { line: number; window: TextPage; }
export interface GrepResult { matches: GrepHit[]; has_more: boolean; next_line: number | null; total_lines: number; total_bytes: number; }
/** Context previews are bounded; an oversized match can be inspected using its returned line coordinate. */
export function grepText(s: TextSource, options: GrepOptions, budget: WireBudget<GrepResult>): GrepResult {
  const pattern = new RegExp(options.pattern, options.ignore_case ? 'i' : '');
  const context = integer(options.context_lines ?? 2, 'context_lines', 0), max = integer(options.max_matches ?? 30, 'max_matches', 1);
  const start = integer(options.start_line ?? 1, 'start_line', 1);
  if (start > s.totalLines + 1) throw new RangeError('start_line outside file');
  const result: GrepResult = { matches: [], has_more: false, next_line: null, total_lines: s.totalLines, total_bytes: s.totalBytes };
  for (let line = start; line <= s.totalLines; line++) {
    if (!pattern.test(s.decode(s.lineStart(line), s.lineStart(line + 1)))) continue;
    if (result.matches.length >= max) { result.has_more = true; result.next_line = line; break; }
    // Start with the actual match. Add prior context only if the whole preview fits.
    const first = Math.max(1, line - context), last = Math.min(s.totalLines, line + context);
    const make = (p: TextPage): GrepResult => ({ ...result, matches: [...result.matches, { line, window: p }], has_more: true, next_line: line + 1 });
    try {
      let p = sliceText(s, { start_line: first, end_line: last }, { maxWireBytes: budget.maxWireBytes, serialize: v => budget.serialize(make(v)) });
      if (p.returned_end_line === null || p.returned_end_line < line) p = sliceText(s, { start_line: line, end_line: last }, { maxWireBytes: budget.maxWireBytes, serialize: v => budget.serialize(make(v)) });
      result.matches.push({ line, window: p });
    } catch (e) {
      if (!(e instanceof WireBudgetError)) throw e;
      if (!result.matches.length) throw e;
      result.has_more = true; result.next_line = line; break;
    }
  }
  assertWireBudget(budget, result);
  return result;
}
export interface SpillSummary {
  blob_id: string;
  total_lines: number;
  total_bytes: number;
  sha256: string;
  head_preview: string;
  tail_preview: string;
  head_end_line: number | null;
  head_end_byte: number;
  next_line: number | null;
  next_byte_offset: number | null;
  tail_start_line: number | null;
  tail_start_byte: number;
  omitted_bytes: number;
}
/** Call only AFTER the original bytes and hash are durably stored. */
export function spillSummary(s: TextSource, blobId: string, sha256: string, budget: WireBudget<SpillSummary>): SpillSummary {
  const make = (h: number, t: number): SpillSummary => {
    const hasGap = h < t;
    const nextLine = hasGap ? s.lineAt(h) : null;
    return {
      blob_id: blobId,
      total_lines: s.totalLines,
      total_bytes: s.totalBytes,
      sha256,
      head_preview: s.decode(0, h),
      tail_preview: s.decode(t, s.totalBytes),
      head_end_line: h > 0 ? s.lineAt(h - 1) : null,
      head_end_byte: h,
      next_line: nextLine,
      next_byte_offset: nextLine === null ? null : h - s.lineStart(nextLine),
      tail_start_line: t < s.totalBytes ? s.lineAt(t) : null,
      tail_start_byte: t,
      omitted_bytes: Math.max(0, t - h),
    };
  };
  assertWireBudget(budget, make(0, s.totalBytes));
  let head = Math.min(1500, s.totalBytes), tail = Math.min(2000, Math.max(0, s.totalBytes - head));
  while (true) {
    const h = s.floorBoundary(head), t = s.ceilBoundary(Math.max(h, s.totalBytes - tail));
    const candidate = make(h, t);
    if (fit(budget, candidate)) return candidate;
    if (head === 0 && tail === 0) throw new WireBudgetError('spill metadata exceeds budget');
    head = Math.floor(head * 0.8); tail = Math.floor(tail * 0.8);
  }
}

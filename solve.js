// FastDiff — a faster drop-in for makefun-diff 1.0.0 (make.fun's own line diff).
//
// It returns, for every input, byte-for-byte the answer makefun-diff 1.0.0's
// diffPatch returns, by the same rule (see the house baseline's
// vendor/makefun-diff/index.js header): lines cut after every "\n", common
// prefix then common suffix kept, Myers's greedy search between them with the
// deletion preferred over the insertion on a tie, no edge-diagonal pruning,
// patch "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", 3 context
// lines, runs at most 6 kept lines apart sharing a hunk, "%" after a line
// with no trailing newline.
//
// Speed comes from removing the reference's per-step allocation, not from a
// different algorithm: the reference builds one path object (plus a component
// object per run) for every (d, k) step of the search, and walks a linked
// list to read the script back. This module instead:
//
//   - interns every distinct line of the case to a small integer id once, so
//     the whole search compares Int32Array entries instead of strings;
//   - runs the same greedy search on flat Int32Arrays, keeping one snapshot
//     of V per depth d (the furthest x on each diagonal), no objects;
//   - backtracks the script from those snapshots with the reference's own
//     choice rule (deletion when it reaches at least as far as the
//     insertion), then renders the patch exactly as the reference does.
//
// Nothing is cached from one case to the next: every run() call interns,
// searches and renders its own input from scratch.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    if (idx === -1) break;
    lines.push(text.slice(start, idx + 1));
    start = idx + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * The edit script of the interned middle slices A (length N) into B (length
 * M) as runs [{ kind, count }] in order, by the reference's rule. The
 * snapshots of V (one Int32Array per depth, compact index j = (k + d) >> 1)
 * are what the backtrack reads: at depth d the furthest x on diagonal k is
 * snaps[d][(k + d) >> 1] - 1, 0 when the diagonal was never reached (V is
 * stored as x + 1 so a fresh array already reads dead everywhere).
 */
function editRuns(A, B) {
  const N = A.length;
  const M = B.length;
  if (N === 0 && M === 0) return [];
  const snaps = [];
  // Depth 0: the snake from (0, 0).
  let cur = new Int32Array(1);
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[x] === B[y]) { x++; y++; }
  cur[0] = x + 1;
  snaps.push(cur);
  if (x === N && y === M) return [{ kind: KEEP, count: x }];
  let prev = cur;
  let D = -1;
  let kEnd = 0;
  outer: for (let d = 1; d <= N + M; d++) {
    cur = new Int32Array(d + 1);
    // Diagonal k = -d (j = 0): only the insertion from diagonal -d + 1.
    {
      const sIns = prev[0];
      if (sIns !== 0 && sIns + d - 2 < M) {
        let xx = sIns - 1;
        let yy = xx + d;
        while (xx < N && yy < M && A[xx] === B[yy]) { xx++; yy++; }
        cur[0] = xx + 1;
        if (xx === N && yy === M) { D = d; kEnd = -d; snaps.push(cur); break outer; }
      }
    }
    // Interior diagonals: both candidates in range.
    for (let j = 1; j < d; j++) {
      const k = 2 * j - d;
      const sDel = prev[j - 1];
      const sIns = prev[j];
      // A move past the end of either text is no candidate; the deletion
      // wins when it reaches at least as far as the insertion.
      const canRemove = sDel !== 0 && sDel <= N;
      const canAdd = sIns !== 0 && sIns - k - 2 < M;
      let xx;
      if (canRemove && (!canAdd || sDel >= sIns - 1)) xx = sDel;
      else if (canAdd) xx = sIns - 1;
      else continue;
      let yy = xx - k;
      while (xx < N && yy < M && A[xx] === B[yy]) { xx++; yy++; }
      cur[j] = xx + 1;
      if (xx === N && yy === M) { D = d; kEnd = k; snaps.push(cur); break outer; }
    }
    // Diagonal k = d (j = d): only the deletion from diagonal d - 1.
    {
      const sDel = prev[d - 1];
      if (sDel !== 0 && sDel <= N) {
        let xx = sDel;
        let yy = xx - d;
        while (xx < N && yy < M && A[xx] === B[yy]) { xx++; yy++; }
        cur[d] = xx + 1;
        if (xx === N && yy === M) { D = d; kEnd = d; snaps.push(cur); break outer; }
      }
    }
    snaps.push(cur);
    prev = cur;
  }
  // Backtrack the script from (D, kEnd): the reverse ops, then reversed.
  // Stored values are x + 1 (0 is dead); the live x at depth d, diagonal k
  // is snaps[d][(k + d) >> 1] - 1.
  const rev = [];
  let k = kEnd;
  let xx = snaps[D][(kEnd + D) >> 1] - 1;
  for (let d = D; d >= 1; d--) {
    const pv = snaps[d - 1];
    const j = (k + d) >> 1;
    const sDel = j - 1 >= 0 ? pv[j - 1] : 0;
    const sIns = j < d ? pv[j] : 0;
    const canRemove = sDel !== 0 && sDel <= N;
    const canAdd = sIns !== 0 && sIns - k - 2 < M;
    if (canRemove && (!canAdd || sDel >= sIns - 1)) {
      // A deletion: the snake ran from (sDel, sDel - k) to (xx, xx - k).
      const keep = xx - sDel;
      if (keep > 0) rev.push([KEEP, keep]);
      rev.push([DELETE, 1]);
      xx = sDel - 1;
      k = k - 1;
    } else {
      // An insertion: the snake ran from (sIns - 1, sIns - 1 - k) to (xx, xx - k).
      const keep = xx - (sIns - 1);
      if (keep > 0) rev.push([KEEP, keep]);
      rev.push([INSERT, 1]);
      xx = sIns - 1;
      k = k + 1;
    }
  }
  // The depth-0 snake, from (0, 0) to (xx, xx).
  if (xx > 0) rev.push([KEEP, xx]);
  rev.reverse();
  // Coalesce consecutive ops of one kind into runs.
  const runs = [];
  for (const [kind, count] of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** makefun-diff 1.0.0's answer for one case's input, faster. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;

  // Intern each distinct line once for this case (fresh per run: nothing
  // carries from one case to the next).
  const ids = new Map();
  const aIds = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let id = ids.get(a[i]);
    if (id === undefined) { id = ids.size; ids.set(a[i], id); }
    aIds[i] = id;
  }
  const bIds = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    let id = ids.get(b[i]);
    if (id === undefined) { id = ids.size; ids.set(b[i], id); }
    bIds[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  // Only a text's last line can lack its "\n": that is the only line a
  // patch writes with one and follows with "%".
  const oldBare = n > 0 && !input.old.endsWith('\n');
  const newBare = m > 0 && !input.new.endsWith('\n');
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) {
        out.push('=', a[at]);
        if (at === n - 1 && oldBare) out.push('\n%\n');
      }
      for (let i = 0; i < c.dels; i++) {
        out.push('-', a[c.o + i]);
        if (c.o + i === n - 1 && oldBare) out.push('\n%\n');
      }
      for (let i = 0; i < c.ins; i++) {
        out.push('+', b[c.p + i]);
        if (c.p + i === m - 1 && newBare) out.push('\n%\n');
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      out.push('=', a[at]);
      if (at === n - 1 && oldBare) out.push('\n%\n');
    }
  }
  return out.join('');
}

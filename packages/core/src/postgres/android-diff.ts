import type { TextStreamDocument } from '@activity-logger/text-stream';
import { ActionConflictError } from '../index.ts';

export class SnapshotConflict extends ActionConflictError {
  constructor() {
    super('Android snapshot cannot be aligned safely.');
  }
}

// Banded LCS over Unicode scalars. A path costing at most "band" insertions
// and deletions cannot leave the band, so all optimal alignments are present.
// Cap storage and work on the Worker. An expensive rewrite with live anchors
// needs explicit recovery, never a whole-stream replacement.
function alignment(a: string[], b: string[], anchored: Uint8Array) {
  const n = a.length,
    m = b.length;
  const infinity = 0x7fff,
    visited = 0x8000;
  for (let band = Math.max(1, Math.abs(n - m)); band < infinity; band *= 2) {
    const width = 2 * band + 1;
    if ((n + 1) * width > 8_000_000) break;
    const costs = new Uint16Array((n + 1) * width).fill(infinity);
    const at = (i: number, j: number) => i * width + j - i + band;
    const cost = (i: number, j: number) =>
      Math.abs(j - i) > band ? infinity : (costs[at(i, j)] ?? infinity) & infinity;
    for (let i = n; i >= 0; i--) {
      for (let j = Math.min(i + band, m); j >= Math.max(0, i - band); j--) {
        costs[at(i, j)] =
          i === n && j === m
            ? 0
            : Math.min(
                i < n ? cost(i + 1, j) + 1 : infinity,
                j < m ? cost(i, j + 1) + 1 : infinity,
                i < n && j < m && a[i] === b[j] ? cost(i + 1, j + 1) : infinity,
              );
      }
    }
    if (cost(0, 0) > band) continue;
    // Visit the optimal-path DAG. Every anchored character must have just
    // one destination (or be unambiguously deleted) across all shortest paths.
    const choice = new Int32Array(n).fill(-2);
    function visit(i: number, j: number) {
      const index = at(i, j);
      costs[index] = cost(i, j) | visited;
    }
    function assign(i: number, j: number) {
      if (anchored[i] && choice[i] !== -2 && choice[i] !== j) throw new SnapshotConflict();
      choice[i] = j;
    }
    visit(0, 0);
    for (let i = 0; i <= n; i++) {
      for (let j = Math.max(0, i - band); j <= Math.min(m, i + band); j++) {
        if (!((costs[at(i, j)] ?? 0) & visited)) continue;
        const d = cost(i, j);
        if (j < m && d === 1 + cost(i, j + 1)) visit(i, j + 1);
        if (i < n && d === 1 + cost(i + 1, j)) {
          assign(i, -1);
          visit(i + 1, j);
        }
        if (i < n && j < m && a[i] === b[j] && d === cost(i + 1, j + 1)) {
          assign(i, j);
          visit(i + 1, j + 1);
        }
      }
    }
    // Trace one coherent edit script through the optimal paths.
    const matches = new Int32Array(n).fill(-1);
    let i = 0,
      j = 0;
    while (i < n) {
      const d = cost(i, j);
      if (j < m && a[i] === b[j] && d === cost(i + 1, j + 1)) matches[i++] = j++;
      else if (d === 1 + cost(i + 1, j)) i++;
      else j++;
    }
    return matches;
  }
  throw new SnapshotConflict();
}

export function patchAndroidSnapshot(doc: TextStreamDocument, next: string) {
  const before = doc.text;
  if (before === next) return;
  const spans = doc.project().spans;
  if (!spans.length || !next) {
    let left = 0,
      right = before.length,
      end = next.length;
    while (left < right && left < end && before[left] === next[left]) left++;
    if (!before.slice(0, left).isWellFormed()) left--;
    while (right > left && end > left && before[right - 1] === next[end - 1]) {
      right--;
      end--;
    }
    if (!before.slice(right).isWellFormed()) {
      right++;
      end++;
    }
    doc.replace(left, right, next.slice(left, end));
    return;
  }
  const a = [...before],
    b = [...next];
  const marked = new Uint8Array(before.length);
  for (const span of spans) marked.fill(1, span.startUtf16, span.endUtf16);
  const offsets = new Int32Array(a.length + 1);
  const anchored = new Uint8Array(a.length);
  let offset = 0;
  for (const [i, char] of a.entries()) {
    offsets[i] = offset;
    anchored[i] = marked[offset] ?? 0;
    offset += char.length;
  }
  offsets[a.length] = offset;
  const matches = alignment(a, b, anchored);
  let right = a.length,
    end = b.length;
  for (let i = a.length - 1; i >= -1; i--) {
    const j = matches[i] ?? -1;
    if (i >= 0 && j < 0) continue;
    if (right !== i + 1 || end !== j + 1)
      doc.replace(offsets[i + 1]!, offsets[right]!, b.slice(j + 1, end).join(''));
    right = i;
    end = j;
  }
  if (doc.text !== next) throw new SnapshotConflict();
}

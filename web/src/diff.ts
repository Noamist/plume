export type DiffLine = { type: 'same' | 'add' | 'del'; text: string };

/** Diff ligne à ligne (LCS) borné pour rester instantané sur de gros documents. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length + b.length > 6000) {
    const same = a.filter((line, i) => line === b[i]).length;
    if (a.length === b.length && same === a.length) return a.map((text) => ({ type: 'same', text }));
    const out: DiffLine[] = [];
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i += 1) {
      if (i >= b.length) out.push({ type: 'del', text: a[i] });
      else if (i >= a.length) out.push({ type: 'add', text: b[i] });
      else if (a[i] === b[i]) out.push({ type: 'same', text: a[i] });
      else {
        out.push({ type: 'del', text: a[i] });
        out.push({ type: 'add', text: b[i] });
      }
    }
    return out;
  }

  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      out.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ type: 'del', text: a[i] });
    i += 1;
  }
  while (j < m) {
    out.push({ type: 'add', text: b[j] });
    j += 1;
  }
  return out;
}

export function diffSummary(before: string, after: string) {
  if (!before) return { added: after ? after.split('\n').length : 0, removed: 0, changed: false, lines: [] as DiffLine[] };
  const lines = diffLines(before, after);
  const added = lines.filter((l) => l.type === 'add').length;
  const removed = lines.filter((l) => l.type === 'del').length;
  return { added, removed, changed: added + removed > 0, lines };
}

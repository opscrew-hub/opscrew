/**
 * A small unified line diff with zero external dependencies, for `repo-write` approvals on edited,
 * unknown or newer generated files (feature 061, plan design 3).
 */

type EditKind = "keep" | "del" | "add";

interface EditOp {
  kind: EditKind;
  line: string;
  oldLine: number;
  newLine: number;
}

function splitLines(text: string): string[] {
  const norm = text.replace(/\r\n/g, "\n");
  if (norm === "") return [];
  const trimmed = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
  return trimmed === "" ? [] : trimmed.split("\n");
}

/** Produces edit operations turning `a` into `b` via LCS dynamic programming. */
function diffOps(a: readonly string[], b: readonly string[]): EditOp[] {
  const m = a.length;
  const n = b.length;
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i * stride + j] =
        a[i] === b[j]
          ? (dp[(i + 1) * stride + (j + 1)] as number) + 1
          : Math.max(dp[(i + 1) * stride + j] as number, dp[i * stride + (j + 1)] as number);
    }
  }
  const ops: EditOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      ops.push({ kind: "keep", line: a[i] as string, oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (
      i < m &&
      (j === n || (dp[(i + 1) * stride + j] as number) >= (dp[i * stride + (j + 1)] as number))
    ) {
      ops.push({ kind: "del", line: a[i] as string, oldLine: i + 1, newLine: j + 1 });
      i++;
    } else {
      ops.push({ kind: "add", line: b[j] as string, oldLine: i + 1, newLine: j + 1 });
      j++;
    }
  }
  return ops;
}

/**
 * Unified diff between `before` and `after` for `path`, with `context` lines around each change
 * (LF-normalized). Returns `""` when both texts have the same lines.
 */
export function unifiedDiff(path: string, before: string, after: string, context = 3): string {
  const a = splitLines(before);
  const b = splitLines(after);
  const ops = diffOps(a, b);
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]?.kind !== "keep") changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return "";

  const ranges: [number, number][] = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const prev = ranges[ranges.length - 1];
    if (prev !== undefined && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const oldCount = slice.filter((op) => op.kind !== "add").length;
    const newCount = slice.filter((op) => op.kind !== "del").length;
    const first = slice[0] as EditOp;
    const oldStart = oldCount === 0 ? Math.max(0, first.oldLine - 1) : first.oldLine;
    const newStart = newCount === 0 ? Math.max(0, first.newLine - 1) : first.newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.kind === "keep" ? " " : op.kind === "del" ? "-" : "+";
      out.push(`${prefix}${op.line}`);
    }
  }
  return out.join("\n");
}

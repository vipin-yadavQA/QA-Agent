/**
 * Page states are most of what a browser test costs, and most actions change only a few lines of the page.
 * After the first full view, the tester gets just the changed lines, with a full view again on a new page,
 * after a big change, every few steps, and whenever it asks for a snapshot.
 */
export interface PageView {
  url: string;
  aria: string;
  /** Diffs sent since the last full view. */
  diffs: number;
}

const CONTEXT = 2;
const MAX_DIFFS_IN_A_ROW = 6;
/** Above this many line comparisons the full view is sent instead. */
const MAX_CELLS = 4_000_000;

/** Changed lines with a little context, or undefined when the two texts are too different to be worth it. */
export function diffLines(before: string, after: string): string | undefined {
  const a = before.split("\n");
  const b = after.split("\n");
  let top = 0;
  while (top < a.length && top < b.length && a[top] === b[top]) top++;
  let endA = a.length;
  let endB = b.length;
  while (endA > top && endB > top && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - top;
  const m = endB - top;
  if (!n && !m) return "";
  if (n * m > MAX_CELLS) return undefined;

  // Longest common subsequence of the middle part.
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = a[top + i] === b[top + j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
  }
  // Each op: line text, sign, and its position in the new text.
  const ops: { sign: " " | "-" | "+"; text: string; at: number }[] = [];
  for (let k = Math.max(0, top - CONTEXT); k < top; k++) ops.push({ sign: " ", text: b[k], at: k });
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[top + i] === b[top + j]) {
      ops.push({ sign: " ", text: b[top + j], at: top + j });
      i++;
      j++;
    } else if (i < n && (j >= m || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) ops.push({ sign: "-", text: a[top + i++], at: top + j });
    else {
      ops.push({ sign: "+", text: b[top + j], at: top + j });
      j++;
    }
  }
  for (let k = endB; k < Math.min(b.length, endB + CONTEXT); k++) ops.push({ sign: " ", text: b[k], at: k });

  const near = ops.map((_, x) => ops.slice(Math.max(0, x - CONTEXT), x + CONTEXT + 1).some((o) => o.sign !== " "));
  const out: string[] = [];
  let open = false;
  ops.forEach((o, x) => {
    if (!near[x]) {
      open = false;
      return;
    }
    if (!open) {
      const under = ancestors(b, o.at, o.text);
      out.push(`@@${under.length ? ` inside: ${under.join(" > ")}` : ""}`);
      open = true;
    }
    out.push(`${o.sign} ${o.text}`);
  });
  return out.join("\n");
}

/** The parent elements of a line, from its indentation, so a changed line can be placed on the page. */
function ancestors(lines: string[], at: number, text: string): string[] {
  const indent = (s: string) => s.length - s.trimStart().length;
  const out: string[] = [];
  let level = indent(text);
  for (let k = at - 1; k >= 0 && level > 0; k--) {
    if (lines[k].trim() && indent(lines[k]) < level) {
      level = indent(lines[k]);
      out.unshift(lines[k].trim().replace(/^- /, "").replace(/:$/, "").slice(0, 80));
    }
  }
  return out.slice(-4);
}

/** What to show the tester for this page, and what to remember for next time. */
export function renderTree(prev: PageView | undefined, url: string, aria: string, opts: { full?: boolean; maxChars: number }): { text: string; view: PageView } {
  const full = () => ({
    text: `Accessibility tree:\n${aria.length > opts.maxChars ? `${aria.slice(0, opts.maxChars)}\n... (accessibility tree truncated at ${opts.maxChars} characters)` : aria}`,
    view: { url, aria, diffs: 0 },
  });
  if (opts.full || !prev || prev.url !== url || prev.diffs >= MAX_DIFFS_IN_A_ROW) return full();
  const diff = diffLines(prev.aria, aria);
  if (diff === undefined || diff.length > Math.min(aria.length, opts.maxChars) * 0.5) return full();
  const view = { url, aria, diffs: prev.diffs + 1 };
  if (!diff) return { text: "Accessibility tree: unchanged since the previous page state.", view };
  return { text: `Accessibility tree: only these lines changed since the previous page state (- removed, + added). Everything else is as before; use snapshot for the full tree.\n${diff}`, view };
}

// Pure, testable diff engine for On-Demand Diff Review (H4):
// Unified rows, Side-by-Side Split pairing, Intra-line word diff, and structured batch-comment formatting.
// Zero timers, zero background polling.

export function untab(text) {
  return String(text ?? "").replace(/[^\t]*\t/g, (s) =>
    s.slice(0, -1).padEnd((s.length - 1) - ((s.length - 1) % 4) + 4)
  );
}

/**
 * Parse unified `git diff` text into per-file sections with numbered rows.
 */
export function parseUnifiedDiff(raw) {
  const files = [];
  if (typeof raw !== "string" || !raw.trim()) return files;
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let current = null;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      current = {
        path: m ? m[2] : line.slice(11).trim(),
        oldPath: m ? m[1] : "",
        added: 0,
        removed: 0,
        rows: [],
      };
      inHunk = false;
      files.push(current);
      continue;
    }
    if (!current) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunk) {
      inHunk = true;
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      current.rows.push({ kind: "@", oldNum: null, newNum: null, text: line });
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (line.startsWith("-")) {
      current.removed++;
      current.rows.push({ kind: "-", oldNum: oldLine++, newNum: null, text: untab(line.slice(1)) });
    } else if (line.startsWith("+")) {
      current.added++;
      current.rows.push({ kind: "+", oldNum: null, newNum: newLine++, text: untab(line.slice(1)) });
    } else if (line.startsWith(" ")) {
      current.rows.push({ kind: " ", oldNum: oldLine++, newNum: newLine++, text: untab(line.slice(1)) });
    }
  }
  return files;
}

/**
 * Tokenize a line into word / whitespace / punctuation runs for readable intra-line word diff.
 */
function tokenize(line) {
  return String(line ?? "").match(/[A-Za-z0-9_]+|[\uAC00-\uD7A3]+|\s+|[^\sA-Za-z0-9_\uAC00-\uD7A3]/g) ?? [];
}

/**
 * Compute bounded intra-line word diff between an old line and a new line.
 * Returns { left: [{ text, changed }], right: [{ text, changed }] }.
 */
export function wordDiff(oldText, newText) {
  const a = tokenize(oldText);
  const b = tokenize(newText);
  // Common prefix & suffix trim keeps highlight tight and O(N) on long lines.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const prefix = a.slice(0, start).join("");
  const midA = a.slice(start, endA + 1).join("");
  const midB = b.slice(start, endB + 1).join("");
  const suffix = a.slice(endA + 1).join("");

  const pack = (mid) => {
    const segs = [];
    if (prefix) segs.push({ text: prefix, changed: false });
    if (mid) segs.push({ text: mid, changed: true });
    if (suffix) segs.push({ text: suffix, changed: false });
    return segs;
  };
  return { left: pack(midA), right: pack(midB) };
}

/**
 * Pair consecutive `-` and `+` blocks into side-by-side Split rows with intra-line word diffs.
 */
export function buildSplitRows(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.kind === "@" || r.kind === " ") {
      out.push({
        kind: r.kind,
        left: r.kind === " " ? { num: r.oldNum, text: r.text, segments: [{ text: r.text, changed: false }] } : null,
        right: r.kind === " " ? { num: r.newNum, text: r.text, segments: [{ text: r.text, changed: false }] } : null,
        hunk: r.kind === "@" ? r.text : null,
      });
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < rows.length && rows[i].kind === "-") dels.push(rows[i++]);
    while (i < rows.length && rows[i].kind === "+") adds.push(rows[i++]);
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) {
      const d = dels[k] ?? null;
      const a = adds[k] ?? null;
      const wd = d && a ? wordDiff(d.text, a.text) : null;
      out.push({
        kind: d && a ? "mod" : d ? "-" : "+",
        left: d ? { num: d.oldNum, text: d.text, segments: wd ? wd.left : [{ text: d.text, changed: true }] } : null,
        right: a ? { num: a.newNum, text: a.text, segments: wd ? wd.right : [{ text: a.text, changed: true }] } : null,
        hunk: null,
      });
    }
  }
  return out;
}

/**
 * Format draft inline comments into a structured batch message compatible with A3 `place_threads`
 * (`path:line \`snippet\` — comment`), returning both the bounded payload and the exact list of
 * included comment IDs (or indices) so truncated/concurrent comments are never dropped on send.
 */
export function formatBatchCommentsWithMeta(comments, { maxChars = 6000 } = {}) {
  if (!Array.isArray(comments) || comments.length === 0) {
    return { text: "", includedIds: [], partial: null, skippedInvalid: 0 };
  }
  const lines = ["Inline review comments:"];
  const includedIds = [];
  let partial = null;
  let used = lines[0].length;
  let skippedInvalid = 0;
  for (let idx = 0; idx < comments.length; idx++) {
    const item = comments[idx];
    const id = item?.id ?? idx;
    const path = String(item?.path ?? "").trim();
    const line = Number(item?.line);
    const rawBody = String(item?.body ?? "").replace(/\s+/g, " ");
    const body = item?.continued ? rawBody.trimEnd() : rawBody.trim();
    if (!path || !Number.isInteger(line) || line < 1 || !body.trim()) {
      skippedInvalid++;
      continue;
    }
    const rawSnippet = String(item?.snippet ?? "").replace(/[`\r\n]/g, " ").trim().slice(0, 80);
    const snippetPart = rawSnippet.length >= 3 ? ` \`${rawSnippet}\`` : "";
    const prefix = `- ${path}:${line}${snippetPart} — `;
    let row = `${prefix}${body}`;
    if (used + row.length + 1 > maxChars) {
      // Never stall the queue or discard unsent text when a single comment alone exceeds maxChars:
      // emit a bounded head chunk (never splitting a UTF-16 surrogate pair) and return the exact
      // unsent tail in `partial` so the caller keeps it staged for the next send/copy.
      if (includedIds.length === 0 && !partial) {
        let basePrefix = prefix;
        if (used + basePrefix.length + 4 > maxChars) {
          basePrefix = `- ${path}:${line} — `;
        }
        const avail = maxChars - used - 1 - basePrefix.length;
        if (avail >= 2) {
          let cut = avail - 1;
          if (cut > 0 && cut < body.length) {
            const code = body.charCodeAt(cut - 1);
            if (code >= 0xd800 && code <= 0xdbff) {
              cut -= 1;
            }
          }
          if (cut >= 1) {
            const head = body.slice(0, cut);
            const remainder = body.slice(cut);
            row = remainder ? `${basePrefix}${head}…` : `${basePrefix}${head}`;
            lines.push(row);
            if (remainder) {
              partial = { id, remainder, continued: true };
            } else {
              includedIds.push(id);
            }
            used += row.length + 1;
            continue;
          }
        }
      }
      continue;
    }
    lines.push(row);
    includedIds.push(id);
    used += row.length + 1;
  }
  return {
    text: lines.length > 1 ? lines.join("\n") : "",
    includedIds,
    partial,
    skippedInvalid,
  };
}

export function applyBatchResult(comments, { includedIds = [], partial = null } = {}) {
  const sentSet = new Set(includedIds);
  const out = [];
  for (const comment of comments) {
    if (sentSet.has(comment.id)) continue;
    if (partial && comment.id === partial.id) {
      out.push({ ...comment, body: partial.remainder, continued: true });
    } else {
      out.push(comment);
    }
  }
  return out;
}

export function formatBatchComments(comments, options) {
  return formatBatchCommentsWithMeta(comments, options).text;
}

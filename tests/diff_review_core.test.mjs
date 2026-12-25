import test from "node:test";
import assert from "node:assert/strict";
import { parseUnifiedDiff, wordDiff, buildSplitRows, formatBatchComments, formatBatchCommentsWithMeta } from "../defaults/mods/diff-review/diff-core.js";

test("parseUnifiedDiff + buildSplitRows pairs modified lines with intra-line word diffs", () => {
  const sample = [
    "diff --git a/src/auth.py b/src/auth.py",
    "index 1111111..2222222 100644",
    "--- a/src/auth.py",
    "+++ b/src/auth.py",
    "@@ -10,3 +10,3 @@ def verify():",
    " context line",
    "-    return check_old(user)",
    "+    return check_new(user)",
    " after line",
  ].join("\n");

  const files = parseUnifiedDiff(sample);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "src/auth.py");
  assert.equal(files[0].added, 1);
  assert.equal(files[0].removed, 1);

  const split = buildSplitRows(files[0].rows);
  assert.equal(split[0].kind, "@");
  assert.equal(split[1].kind, " ");
  assert.equal(split[2].kind, "mod");
  assert.equal(split[2].left.num, 11);
  assert.equal(split[2].right.num, 11);
  assert.deepEqual(
    split[2].left.segments.filter(s => s.changed).map(s => s.text),
    ["check_old"]
  );
  assert.deepEqual(
    split[2].right.segments.filter(s => s.changed).map(s => s.text),
    ["check_new"]
  );
});

test("wordDiff handles Korean tokens and formatBatchComments matches A3 place_threads format", () => {
  const wd = wordDiff("권한 검사 실패", "권한 검증 실패");
  assert.deepEqual(wd.left.filter(s => s.changed).map(s => s.text), ["검사"]);
  assert.deepEqual(wd.right.filter(s => s.changed).map(s => s.text), ["검증"]);

  const msg = formatBatchComments([
    { path: "src/auth.py", line: 11, snippet: "return check_new(user)", body: "handle None user" },
    { path: "", line: 0, snippet: "", body: "invalid skipped" },
  ]);
  assert.equal(msg, "Inline review comments:\n- src/auth.py:11 `return check_new(user)` — handle None user");
});

test("parseUnifiedDiff preserves deleted lines starting with --- inside hunks and keeps line numbers accurate", () => {
  const sqlDiff = [
    "diff --git a/schema.sql b/schema.sql",
    "index 1111111..2222222 100644",
    "--- a/schema.sql",
    "+++ b/schema.sql",
    "@@ -5,3 +5,2 @@",
    " SELECT 1;",
    "--- old comment",
    " SELECT 2;",
  ].join("\n");

  const files = parseUnifiedDiff(sqlDiff);
  assert.equal(files.length, 1);
  assert.equal(files[0].removed, 1);
  assert.equal(files[0].rows.length, 4);
  assert.deepEqual(files[0].rows[2], { kind: "-", oldNum: 6, newNum: null, text: "-- old comment" });
  assert.deepEqual(files[0].rows[3], { kind: " ", oldNum: 7, newNum: 6, text: "SELECT 2;" });
});

test("formatBatchCommentsWithMeta reports exact includedIds when capped by maxChars", () => {
  const items = [
    { id: 10, path: "a.py", line: 1, snippet: "foo()", body: "first comment" },
    { id: 11, path: "b.py", line: 2, snippet: "bar()", body: "second comment that overflows cap" },
  ];
  const res = formatBatchCommentsWithMeta(items, { maxChars: 75 });
  assert.deepEqual(res.includedIds, [10]);
  assert.ok(res.text.includes("a.py:1"));
  assert.ok(!res.text.includes("b.py:2"));
});

test("formatBatchCommentsWithMeta truncates an oversize first comment instead of stalling the queue", () => {
  const items = [
    { id: 1, path: "한글/파일.py", line: 12, snippet: "do_work()", body: "x".repeat(500) },
    { id: 2, path: "b.py", line: 3, snippet: "ok()", body: "short" },
  ];
  const res = formatBatchCommentsWithMeta(items, { maxChars: 120 });
  assert.equal(res.includedIds.includes(1), true);
  assert.ok(res.text.length <= 120);
  assert.ok(res.text.includes("한글/파일.py:12"));
});

import test from "node:test";
import assert from "node:assert/strict";
import { parseUnifiedDiff, wordDiff, buildSplitRows, formatBatchComments } from "../defaults/mods/diff-review/diff-core.js";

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

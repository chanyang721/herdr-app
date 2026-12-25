// On-demand Diff Review overlay/tab mod (H4):
// Unified/Split toggle + intra-line word diff + inline comments batch send.
// Zero background timers, zero watchFolder loops (Slim V2).

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, exec, hc, checking, theme, settings } from "herdr";
import { parseUnifiedDiff, buildSplitRows, formatBatchComments } from "./diff-core.js";

const GIT_READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

function activeLocation() {
  const space = spaces().find(s => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || "", on, terminal: f?.terminal || pane?.terminal || null };
}

export default class DiffReview extends View {
  init(_props, cx) {
    this.mode = "split"; // "split" | "unified"
    this.files = [];
    this.selected = 0;
    this.comments = []; // [{ path, line, snippet, body }]
    this.draftTarget = null;
    this.loading = false;
    this.sending = false;
    this.notice = "";
    this.error = "";
    this.input = InputState.new({ placeholder: "Add inline comment and press Enter..." });
    this.input.on("submit", (_e, cx) => this.saveDraftComment(cx));
    if (!checking()) this.refresh(cx);
  }

  refresh(cx) {
    if (this.loading) return;
    const loc = activeLocation();
    if (!loc.cwd) {
      this.files = [];
      this.error = "No active workspace folder";
      cx.notify();
      return;
    }
    this.loading = true;
    this.error = "";
    this.notice = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await exec("git", [...GIT_READ, "diff", "--no-ext-diff", "--unified=3"], { cwd: loc.cwd, on: loc.on });
        if (res?.code !== 0) {
          this.error = (res?.stderr || "git diff failed").trim().slice(0, 200);
          this.files = [];
        } else {
          this.files = parseUnifiedDiff(res.stdout || "");
          this.selected = Math.min(this.selected, Math.max(0, this.files.length - 1));
        }
      } catch (err) {
        this.error = String(err?.message || err || "git diff failed");
        this.files = [];
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  saveDraftComment(cx) {
    if (!this.draftTarget) return;
    const body = this.input.value().trim();
    if (!body) return;
    this.comments.push({ ...this.draftTarget, body });
    this.input.set_value("");
    this.draftTarget = null;
    this.notice = `${this.comments.length} comment(s) staged`;
    cx.notify();
  }

  sendBatch(cx) {
    if (this.sending || !this.comments.length) return;
    const payload = formatBatchComments(this.comments);
    if (!payload) return;
    const loc = activeLocation();
    if (!loc.terminal) {
      cx.write_to_clipboard(payload);
      this.notice = "No target terminal; copied comments to clipboard";
      cx.notify();
      return;
    }
    this.sending = true;
    this.notice = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await hc(["send", "--", loc.terminal, payload]);
        if (res?.code === 0) {
          this.comments = [];
          this.notice = `Sent review comments to ${loc.terminal}`;
        } else {
          this.error = (res?.stderr || "hc send failed").trim().slice(0, 200);
        }
      } catch (err) {
        this.error = String(err?.message || err || "hc send failed");
      } finally {
        this.sending = false;
        cx.notify();
      }
    });
  }

  renderSegments(rowKey, segments, accentBg) {
    return h_flex().min_w(0).overflow_hidden().children(
      segments.map((seg, idx) =>
        div()
          .id(`seg-${rowKey}-${idx}`)
          .when(seg.changed, el => el.bg(accentBg).rounded(2))
          .child(seg.text || " ")
      )
    );
  }

  render(_cx) {
    const t = theme();
    const font = settings().terminal_font_family;
    const file = this.files[this.selected] ?? null;
    const splitRows = file && this.mode === "split" ? buildSplitRows(file.rows) : [];
    const unifiedRows = file && this.mode === "unified" ? file.rows : [];

    const header = h_flex().h(34).px(10).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome)
      .child(div().font_semibold().text_size(12.5).text_color(t.foreground).child("Diff Review"))
      .child(div().id("mode-split").px(8).py(3).rounded(5).cursor_pointer()
        .bg(this.mode === "split" ? t.raised : t.chrome).text_color(t.foreground).text_size(11.5)
        .on_click((_e, cx) => { this.mode = "split"; cx.notify(); }).child("Split"))
      .child(div().id("mode-unified").px(8).py(3).rounded(5).cursor_pointer()
        .bg(this.mode === "unified" ? t.raised : t.chrome).text_color(t.foreground).text_size(11.5)
        .on_click((_e, cx) => { this.mode = "unified"; cx.notify(); }).child("Unified"))
      .child(div().id("diff-refresh").px(8).py(3).rounded(5).cursor_pointer().hover(s => s.bg(t.hover))
        .text_color(t.muted).text_size(11.5)
        .on_click((_e, cx) => this.refresh(cx)).child(this.loading ? "Refreshing..." : "Refresh"))
      .child(div().flex_1())
      .when(this.comments.length > 0, el => el.child(
        div().id("diff-send-batch").px(10).py(3).rounded(5).cursor_pointer().bg(t.accent).text_color(t.background).text_size(11.5)
          .on_click((_e, cx) => this.sendBatch(cx))
          .child(this.sending ? "Sending..." : `Send ${this.comments.length} comment${this.comments.length === 1 ? "" : "s"}`)
      ));

    const fileList = v_flex().w(220).flex_none().border_r(1).border_color(t.border).p(6).gap(3).children(
      this.files.map((f, idx) =>
        h_flex().id(`diff-file-${idx}`).px(8).py(5).rounded(5).cursor_pointer().gap(6).items_center()
          .bg(idx === this.selected ? t.selected : t.background).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { this.selected = idx; this.draftTarget = null; cx.notify(); })
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(f.path))
          .child(div().text_size(11).text_color(t.muted).child(`+${f.added}/-${f.removed}`))
      )
    );

    const diffBody = !file
      ? div().flex_1().p(16).text_size(12.5).text_color(t.muted).child(this.error || (this.loading ? "Loading diff..." : "Working tree has no unstaged diff."))
      : v_flex().flex_1().min_w(0).font_family(font).text_size(11.5)
          .child(v_virtual_list(
            "diff-rows",
            this.mode === "split" ? splitRows.length : unifiedRows.length,
            20,
            (i) => {
              if (this.mode === "split") {
                const row = splitRows[i];
                if (row.kind === "@") {
                  return div().px(8).bg(t.chrome).text_color(t.muted).child(row.hunk || "");
                }
                const pick = (side) => (_e, cx) => {
                  const target = side === "right" ? row.right : row.left;
                  if (!target?.num) return;
                  this.draftTarget = { path: file.path, line: target.num, snippet: target.text };
                  cx.notify();
                };
                return h_flex().w_full().h(20).gap(4)
                  .child(h_flex().id(`split-left-${i}`).flex_1().min_w(0).px(6).gap(6).cursor_pointer().on_click(pick("left"))
                    .child(div().w(36).text_color(t.dim).child(row.left?.num ? String(row.left.num) : ""))
                    .child(row.left ? this.renderSegments(`l-${i}`, row.left.segments, t.hover) : div()))
                  .child(h_flex().id(`split-right-${i}`).flex_1().min_w(0).px(6).gap(6).border_l(1).border_color(t.border).cursor_pointer().on_click(pick("right"))
                    .child(div().w(36).text_color(t.dim).child(row.right?.num ? String(row.right.num) : ""))
                    .child(row.right ? this.renderSegments(`r-${i}`, row.right.segments, t.selected) : div()));
              }
              const row = unifiedRows[i];
              const lineNum = row.newNum ?? row.oldNum;
              return h_flex().id(`unified-row-${i}`).w_full().h(20).px(8).gap(8).cursor_pointer()
                .on_click((_e, cx) => {
                  if (!lineNum) return;
                  this.draftTarget = { path: file.path, line: lineNum, snippet: row.text };
                  cx.notify();
                })
                .child(div().w(36).text_color(t.dim).child(lineNum ? String(lineNum) : ""))
                .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(`${row.kind === "@" ? "" : row.kind}${row.text}`));
            }
          ));

    const composer = this.draftTarget
      ? h_flex().p(8).gap(8).border_t(1).border_color(t.border).bg(t.chrome).items_center()
          .child(div().text_size(11.5).text_color(t.muted).child(`${this.draftTarget.path}:${this.draftTarget.line}`))
          .child(div().flex_1().child(Input.new(this.input)))
          .child(div().id("comment-add").px(8).py(4).rounded(5).cursor_pointer().bg(t.accent).text_color(t.background).text_size(11.5)
            .on_click((_e, cx) => this.saveDraftComment(cx)).child("Add"))
      : null;

    return v_flex().size_full().bg(t.background).text_color(t.foreground)
      .child(header)
      .when(Boolean(this.notice || this.error), el => el.child(
        div().px(10).py(4).border_b(1).border_color(t.border).text_size(11.5).text_color(this.error ? t.blocked : t.muted).child(this.error || this.notice)
      ))
      .child(h_flex().flex_1().min_h(0).child(fileList).child(diffBody))
      .when(Boolean(composer), el => el.child(composer));
  }
}

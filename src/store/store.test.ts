import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeProgress } from "./progress-sync";
import { emptyProgress, sanitizeProgress, sanitizeSettings } from "./store";

const card = { due: 1, s: 2, d: 5, el: 0, sd: 1, ls: 0, reps: 1, lapses: 0, st: 2, seen: 1 };

test("keeps valid progress and drops malformed records", () => {
  const p = sanitizeProgress(
    {
      version: 2,
      cards: { ok: card, bad: { ...card, d: 99 }, worse: "x" },
      bookmarks: ["ok", 3],
      days: { "2026-10-25": { n: 1, r: 2, c: 1, t: 30 }, nope: { n: 1, r: 1, c: 1, t: 1 } },
      typing: [{ at: 1, mode: "word", items: 10, wpm: 40, accuracy: 98 }, { at: 1, mode: "hack", items: 1, wpm: 1, accuracy: 1 }],
    },
    "word-atlas-open",
  );
  assert.deepEqual(Object.keys(p.cards), ["ok"]);
  assert.deepEqual(p.bookmarks, ["ok"]);
  assert.deepEqual(Object.keys(p.days), ["2026-10-25"]);
  assert.equal(p.typing.length, 1);
});

test("rejects other versions and unknown settings", () => {
  assert.deepEqual(sanitizeProgress({ version: 1, cards: { ok: card } }, "x").cards, {});
  const s = sanitizeSettings({ accent: "fr", dailyNew: 1e9, theme: "dark", retention: 0.5 });
  assert.equal(s.accent, "uk");
  assert.equal(s.dailyNew, 10);
  assert.equal(s.theme, "dark");
  assert.equal(s.retention, 0.9);
});

test("merges independent device activity without reviving removed bookmarks", () => {
  const date = "2026-12-03";
  const base = { ...emptyProgress("word-atlas-open"), bookmarks: ["old"], days: { [date]: { n: 0, r: 1, c: 0, t: 12 } } };
  const local = { ...base, bookmarks: ["local"], days: { [date]: { n: 0, r: 2, c: 0, t: 20 } } };
  const remote = { ...base, bookmarks: ["remote", "old"], days: { [date]: { n: 1, r: 2, c: 1, t: 19 } } };
  const merged = mergeProgress(base, local, remote);
  assert.deepEqual(merged.bookmarks, ["local", "remote"]);
  assert.deepEqual(merged.days[date], { n: 1, r: 3, c: 1, t: 27 });
});

test("keeps the most recent review when both devices changed one card", () => {
  const base = emptyProgress("word-atlas-open");
  const local = { ...base, cards: { word: { ...card, st: 2 as const, last: 10 } } };
  const remote = { ...base, cards: { word: { ...card, st: 2 as const, last: 20 } } };
  assert.equal(mergeProgress(base, local, remote).cards.word.last, 20);
});

// "Why this clip?" formatting and queue re-planning helpers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { topReasons, spliceAfter, vibeById, VIBES } from "../src/lib/why.js";

test("top reasons: strongest first, interests show their strength, at most three", () => {
  const why = { kind: "watch", label: "Because you watch street food", signals: [
    { kind: "love", label: "You love: street food", value: 0.82 },
    { kind: "explore", label: "Exploring: woodworking", value: 0.41 },
    { kind: "fresh", label: "Fresh: new today", value: 0.2 },
    { kind: "instant", label: "Plays instantly", value: 0.25 },
  ] };
  const r = topReasons(why);
  assert.deepEqual(r.map((x) => x.text), ["You love: street food (0.82)", "Exploring: woodworking", "Fresh: new today"]);
  assert.equal(r[0].strength, 1);
  assert.ok(r[1].strength > 0.45 && r[1].strength < 0.55);
});

test("top reasons: a wild card has no number and still reads in full", () => {
  const r = topReasons({ signals: [{ kind: "wild", label: "Wild card: a deliberate surprise", value: null }, { kind: "explore", label: "Exploring: chess", value: 0.6 }] });
  assert.equal(r[0].text, "Wild card: a deliberate surprise");
  assert.equal(r[0].icon, "🎲");
  assert.equal(r[0].strength, 1);
});

test("top reasons: older clips without a breakdown fall back to their label", () => {
  assert.deepEqual(topReasons({ kind: "search", label: "You searched chess" }).map((x) => x.text), ["You searched chess"]);
  assert.deepEqual(topReasons(null), []);
});

test("spliceAfter keeps everything up to the current clip and drops duplicates of it", () => {
  const items = [{ impressionId: "a", id: "1" }, { impressionId: "b", id: "2" }, { impressionId: "c", id: "3" }];
  const out = spliceAfter(items, "b", [{ impressionId: "x", id: "9" }, { impressionId: "y", id: "2" }]);
  assert.deepEqual(out.map((i) => i.impressionId), ["a", "b", "x"]);
  assert.equal(spliceAfter(items, "zz", []), items, "unknown current clip leaves the list alone");
});

test("vibe lookup falls back to For you", () => {
  assert.equal(vibeById("chill").label, "Chill");
  assert.equal(vibeById("bogus").id, "auto");
  assert.equal(VIBES.length, 5);
});

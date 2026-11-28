// Feed accuracy on the real feed path: simulated viewers with known taste use the app over HTTP
// (GET /api/feed, POST /api/events, POST /api/engagement, exactly as the player does) and we check
// how often the feed shows them clips they truly love. See test/sim/feedSim.js for the viewers and
// scripts/eval-ranking.js for the full report comparing rankers.
//
// Thresholds sit below what the ranker reaches today (see the numbers in docs/ranking.md) with room
// for run-to-run randomness, and well above what a ranker that stops learning would get.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.AXOL_DB_PATH = ":memory:";
process.env.AXOL_DISABLE_AI = "1";
delete process.env.YOUTUBE_API_KEY;
delete process.env.APIFY_TOKEN;
delete process.env.DISCOVERY_PROVIDER_URL;

const { simulate, summarize, LOVED, DISLIKED } = await import("./sim/feedSim.js");

const SESSIONS = 10;
const RANGES = [[0, 2], [2, 6], [6, SESSIONS]];
const runs = [];
for (const [seed, catalogSeed] of [[100, 1], [101, 2]]) runs.push(...await simulate({ engine: "reels", sessions: SESSIONS, copies: 2, seed, catalogSeed }));
const report = summarize(runs, RANGES);
const pct = (x) => `${Math.round(x * 100)}%`;
const share = (name, from, to, pred) => {
  const items = runs.filter((r) => r.name === name).flatMap((r) => r.sessions.slice(from, to).flatMap((s) => s.items));
  return items.filter(pred).length / items.length;
};

test("feed accuracy: once it has seen a couple of visits, most of the feed is clips the viewer loves", () => {
  const [, mid, late] = report.overall;
  assert.ok(mid.hit >= 0.62, `visits 3-6: ${pct(mid.hit)} loved`);
  assert.ok(late.hit >= 0.5, `visits 7-10: ${pct(late.hit)} loved`);
  assert.ok(mid.miss <= 0.05, `visits 3-6: ${pct(mid.miss)} disliked`);
});

test("feed accuracy: it finds loves the viewer never stated, from watch time alone", () => {
  const noOnboarding = share("no onboarding", 2, SESSIONS, (i) => i.taste >= LOVED);
  assert.ok(noOnboarding >= 0.5, `no onboarding, visits 3-10: ${pct(noOnboarding)} loved`);
  const unstated = share("loves what they didn't say", 2, SESSIONS, (i) => i.taste >= LOVED);
  assert.ok(unstated >= 0.55, `unstated loves, visits 3-10: ${pct(unstated)} loved`);
});

test("feed accuracy: what the viewer says at onboarding but skips stops being shown", () => {
  const disliked = share("said one thing, watches another", 2, SESSIONS, (i) => i.taste <= DISLIKED);
  assert.ok(disliked <= 0.05, `visits 3-10: ${pct(disliked)} of the feed is the topic they skip`);
});

test("feed accuracy: when taste changes, the old topic is dropped within a visit", () => {
  // Taste changes at visit 7. Visit 7 itself can't know; from visit 9 the old topic should be rare.
  const after = share("taste changes", 8, SESSIONS, (i) => i.taste <= DISLIKED);
  assert.ok(after <= 0.2, `visits 9-10: ${pct(after)} still the topic they've gone off`);
});

test("feed path: AXOL_RANKER=classic still serves a full feed through the same routes", async () => {
  const classic = await simulate({ engine: "classic", sessions: 2, copies: 1, seed: 5 });
  for (const v of classic) for (const s of v.sessions) assert.equal(s.items.length, 8, `${v.name} got a full batch`);
});

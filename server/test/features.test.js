// "Why this clip?", vibe modes and saved clips, on the fixed fixture catalog in memory.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.AXOL_DB_PATH = ":memory:";
process.env.AXOL_DISABLE_AI = "1";
delete process.env.YOUTUBE_API_KEY;
delete process.env.APIFY_TOKEN;

const { CATALOG, byId } = await import("./fixtures/catalog.js");
const { loadCatalog, makeViewer, serveQueue, interestsOf } = await import("./helpers.js");
const { q } = await import("../src/db.js");
const { buildModel, scoreVideo, rankBatch, signals, compactWhy } = await import("../src/ranker.js");
const { serveBatch, storedWhy, switchVibe, SteerError } = await import("../src/feedService.js");
const { getVibe, setVibe, vibeFit, modeDamp, tagFitsVibe, vibeList, VIBE_IDS } = await import("../src/vibes.js");
const { saveClip, unsaveClip, listSaved, playSaved, savedSet, savedCount } = await import("../src/saves.js");
const { engagementScore, learnFromImpression } = await import("../src/learner.js");

loadCatalog();
const mid = () => 0.5;
const motoFan = () => buildModel({ interests: [{ tag: "motocross", weight: 3, positive: 6, impressions: 8, origin: "learned" }], totalViews: 30 });

/* ---------------------------------- why this clip ---------------------------------- */

test("why: a matched interest becomes a plain \"You love\" line carrying its strength", () => {
  const s = scoreVideo(byId["moto-race"], motoFan(), { rand: mid });
  const love = s.why.signals.find((x) => x.kind === "love");
  assert.ok(love, "the interest that picked the clip is listed");
  assert.equal(love.label, "You love: motocross");
  assert.ok(love.value > 0 && Math.abs(love.value - s.match) < 0.02, "the number is what the interest added");
  const values = s.why.signals.map((x) => x.value);
  assert.deepEqual(values, values.slice().sort((a, b) => b - a), "strongest reason first");
  assert.ok(s.why.signals.length <= 4);
});

test("why: an untested topic shows as \"Exploring\", naming the clip's subject, not a format word", () => {
  const fresh = buildModel({ interests: [], totalViews: 0 });
  const s = scoreVideo(byId["wood-tools"], fresh, { rand: mid });
  const ex = s.why.signals.find((x) => x.kind === "explore");
  assert.ok(ex);
  assert.equal(ex.label, "Exploring: woodworking");
  assert.ok(!s.why.signals.some((x) => x.kind === "love"), "nothing claims a love the viewer never showed");
});

test("why: asked-for and guessed interests are worded honestly", () => {
  const out = signals({ links: [
    { interest: { key: "a", tag: "coffee", positive: 0, origin: "onboarding" }, value: 0.8 },
    { interest: { key: "b", tag: "street-food", positive: 0, origin: "ai" }, value: 0.4 },
  ] });
  assert.deepEqual(out.map((x) => x.label), ["You asked for: coffee", "Might be your thing: street food"]);
});

test("why: the wild card says so", () => {
  const viewer = buildModel({ interests: [{ tag: "coffee", weight: 2, positive: 3, impressions: 4 }], totalViews: 10 });
  const batch = rankBatch(CATALOG, viewer, 6, { rand: mid, mode: "surprise" }); // Surprise me always slots one
  const wild = batch.find((p) => p.why.signals?.[0]?.kind === "wild");
  assert.ok(wild, "one pick is flagged as the wild card");
  assert.match(wild.why.signals[0].label, /^Wild card/);
});

test("why: the explanation is stored with the impression and read back unchanged", () => {
  const viewer = makeViewer([{ tag: "motocross", weight: 3, positive: 6, impressions: 8 }]);
  const items = serveBatch(viewer, CATALOG, 5, { rand: mid });
  assert.equal(items.length, 5);
  for (const it of items) {
    assert.ok(Array.isArray(it.why.signals));
    const stored = storedWhy(viewer, it.impressionId);
    assert.deepEqual(stored.signals, it.why.signals);
    assert.equal(stored.label, it.reason);
    assert.equal(stored.mode, "auto");
  }
  assert.equal(storedWhy(makeViewer(), items[0].impressionId), null, "another viewer cannot read it");
  assert.deepEqual(Object.keys(compactWhy(items[0].why)).sort(), ["detail", "kind", "label", "signals"]);
});

/* ----------------------------------- vibe modes ------------------------------------ */

test("vibes: tags are matched by word, so asmr-cooking fits Chill and skills do not fit Learn by accident", () => {
  assert.ok(tagFitsVibe("asmr-cooking", "chill"));
  assert.ok(tagFitsVibe("tutorial", "learn"));
  assert.ok(tagFitsVibe("highlight", "hype"));
  assert.ok(!tagFitsVibe("motocross-racing", "chill"));
  assert.equal(vibeFit([{ tag: "coffee", relevance: 1 }], "surprise").fit, 0);
  assert.deepEqual(vibeList().map((v) => v.id), VIBE_IDS);
});

test("vibes: a mode lifts clips that fit it and says so in the Why panel", () => {
  const viewer = buildModel({ interests: [{ tag: "coffee", weight: 2, positive: 3, impressions: 4 }], totalViews: 10 });
  const auto = scoreVideo(byId["coffee-pov"], viewer, { rand: mid });
  const chill = scoreVideo(byId["coffee-pov"], viewer, { rand: mid, mode: "chill" });
  assert.ok(chill.total > auto.total, "satisfying/asmr coffee rises in Chill");
  assert.match(chill.why.signals.find((x) => x.kind === "vibe").label, /^Fits Chill mode/);
  assert.ok(!auto.why.signals.some((x) => x.kind === "vibe"));

  const learnTop = rankBatch(CATALOG, buildModel({ totalViews: 10 }), 3, { rand: mid, mode: "learn", wild: false }).map((p) => p.video.id);
  assert.ok(learnTop.some((id) => ["coffee-tutorial", "bmx-1"].includes(id)), "a tutorial makes Learn's top three");
});

test("vibes: Surprise me favours exploration over known interests", () => {
  const viewer = motoFan();
  const known = scoreVideo(byId["moto-race"], viewer, { rand: mid, mode: "surprise" });
  const knownAuto = scoreVideo(byId["moto-race"], viewer, { rand: mid });
  const novel = scoreVideo(byId["wood-tools"], viewer, { rand: mid, mode: "surprise" });
  const novelAuto = scoreVideo(byId["wood-tools"], viewer, { rand: mid });
  assert.ok(known.match < knownAuto.match);
  assert.ok(novel.explore > novelAuto.explore);
});

test("vibes: switching mode is persisted, re-plans the queue, and never touches the interest model", () => {
  const viewer = makeViewer([{ tag: "coffee", weight: 2, positive: 3, impressions: 4 }, { tag: "motocross", weight: 1, positive: 1, impressions: 2 }]);
  assert.equal(getVibe(viewer), "auto");
  const before = interestsOf(viewer);
  const queue = serveQueue(viewer, ["bmx-1", "bmx-2"]);
  const out = switchVibe(viewer, { mode: "chill", queue });
  assert.equal(out.mode, "chill");
  assert.equal(getVibe(viewer), "chill");
  assert.equal(out.released, 2, "unplayed queued clips are released");
  assert.ok(out.queue.length > 0);
  assert.ok(q.all("SELECT mode FROM impressions WHERE user_id = ? AND mode = 'chill'", viewer).length === out.queue.length, "each clip remembers its mode");
  assert.deepEqual(interestsOf(viewer), before, "the learned profile is untouched");
  assert.throws(() => switchVibe(viewer, { mode: "nope" }), SteerError);
  setVibe(viewer, "auto");
  assert.equal(getVibe(viewer), "auto");
});

test("vibes: watching what the mode chose teaches less and adopts no new vibe interest", () => {
  assert.equal(modeDamp("", "satisfying"), 1);
  assert.equal(modeDamp("chill", "satisfying"), 0.5);
  assert.equal(modeDamp("chill", "coffee"), 0.5); // coffee is one of Chill's words
  assert.equal(modeDamp("chill", "motocross"), 1);

  const full = { watched_ms: 30000, duration_ms: 20000, replays: 0 };
  const run = (mode) => {
    const viewer = makeViewer([{ tag: "satisfying", weight: 1, positive: 1, impressions: 1 }]);
    const [id] = serveQueue(viewer, ["coffee-pov"]);
    q.run("UPDATE impressions SET mode = ? WHERE id = ?", mode, id);
    learnFromImpression(viewer, { id, ...full, mode }, byId["coffee-pov"]);
    return interestsOf(viewer);
  };
  const plain = run(""), chill = run("chill");
  const w = (rows, tag) => rows.find((r) => r.tag === tag)?.weight;
  assert.ok(w(chill, "satisfying") - 1 < (w(plain, "satisfying") - 1) * 0.6, "a Chill-mode watch moves 'satisfying' about half as much");
  assert.ok(!chill.some((r) => r.tag === "asmr"), "the mode's own vibe is not adopted as a new interest");
});

/* ---------------------------------- saved clips ------------------------------------ */

test("saved: save is idempotent, listed newest first, and marked on later feed items", () => {
  const viewer = makeViewer();
  const [a, b] = serveQueue(viewer, ["coffee-tutorial", "ski-racing"]);
  saveClip(viewer, a);
  saveClip(viewer, a);
  q.run("UPDATE saves SET created_at = created_at - 1000 WHERE user_id = ?", viewer); // a is older
  saveClip(viewer, b);
  assert.equal(savedCount(viewer), 2);
  const list = listSaved(viewer);
  assert.deepEqual(list.items.map((i) => i.id), ["ski-racing", "coffee-tutorial"]);
  assert.ok(list.items.every((i) => i.saved && i.playable));
  assert.deepEqual([...savedSet(viewer, ["coffee-tutorial", "moto-race"])], ["coffee-tutorial"]);
  const items = serveBatch(viewer, [byId["coffee-tutorial"], byId["moto-race"]], 2, { rand: mid, wild: false });
  assert.equal(items.find((i) => i.id === "coffee-tutorial").saved, true);
  assert.equal(items.find((i) => i.id === "moto-race").saved, false);
  assert.throws(() => saveClip(makeViewer(), a), /unknown clip/, "nobody can save through someone else's impression");
});

test("saved: unsave by impression or by clip id", () => {
  const viewer = makeViewer();
  const [a, b] = serveQueue(viewer, ["coffee-tutorial", "ski-racing"]);
  saveClip(viewer, a); saveClip(viewer, b);
  unsaveClip(viewer, { impressionId: a });
  assert.equal(q.get("SELECT saved FROM impressions WHERE id = ?", a).saved, 0);
  unsaveClip(viewer, { videoId: "ski-racing" });
  assert.equal(listSaved(viewer).total, 0);
});

test("saved: saving counts as a positive learning signal, like a like", () => {
  const base = { watched_ms: 6000, duration_ms: 20000, replays: 0 };
  assert.ok(engagementScore({ ...base, saved: 1 }) > engagementScore(base));
  assert.ok(engagementScore({ ...base, saved: 1 }) >= engagementScore({ ...base, liked: 1 }));
  const learn = (save) => {
    const viewer = makeViewer([{ tag: "coffee", weight: 1, positive: 1, impressions: 1 }]);
    const [id] = serveQueue(viewer, ["coffee-tutorial"]);
    if (save) saveClip(viewer, id);
    const imp = q.get("SELECT * FROM impressions WHERE id = ?", id);
    learnFromImpression(viewer, { ...imp, ...base }, byId["coffee-tutorial"]);
    return interestsOf(viewer).find((r) => r.tag === "coffee").weight;
  };
  assert.ok(learn(true) > 1, "a saved clip watched a third of the way still raises the topic");
  assert.ok(learn(true) > learn(false));
});

test("saved: the collection plays in order with fresh impressions; unplayable clips are left out", () => {
  const viewer = makeViewer();
  const [a, b] = serveQueue(viewer, ["coffee-tutorial", "moto-race"]);
  saveClip(viewer, a); saveClip(viewer, b);
  q.run("UPDATE videos SET tagged = 2 WHERE id = 'moto-race'");
  try {
    const items = playSaved(viewer, ["moto-race", "coffee-tutorial", "not-saved"]);
    assert.deepEqual(items.map((i) => i.id), ["coffee-tutorial"]);
    assert.equal(items[0].why.kind, "saved");
    assert.equal(items[0].saved, true);
    assert.notEqual(items[0].impressionId, a, "watching again is a new impression");
    assert.equal(listSaved(viewer).items.find((i) => i.id === "moto-race").playable, false);
  } finally {
    q.run("UPDATE videos SET tagged = 1 WHERE id = 'moto-race'");
  }
});

test("saved: deleting an account removes its saves", () => {
  const viewer = makeViewer();
  const [a] = serveQueue(viewer, ["coffee-tutorial"]);
  saveClip(viewer, a);
  q.run("DELETE FROM users WHERE id = ?", viewer);
  assert.equal(q.get("SELECT COUNT(*) AS n FROM saves WHERE user_id = ?", viewer).n, 0);
});

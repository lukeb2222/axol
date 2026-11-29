import { Router } from "express";
import { db, q, uid, now, transaction } from "../db.js";
import { config } from "../config.js";
import { requireAuth } from "../auth.js";
import { onboard, getProfile, maybeResynthesize } from "../profileService.js";
import { unseenCandidates } from "../ranker.js";
import { openingItems, promotionStats, isPromoImpression } from "../promotions.js";
import { track } from "../activity.js";
import { referralState, submitAd, sponsoredItem, AdError } from "../referrals.js";
import { adminRouter } from "./admin.js";
import { serveBatch, steerFeed, SteerError, switchVibe, storedWhy } from "../feedService.js";
import { getVibe, vibeList } from "../vibes.js";
import { saveClip, unsaveClip, listSaved, playSaved, SaveError } from "../saves.js";
import { boostTopic, muteTopic, removeTopic } from "../preferences.js";
import { runDiscovery, upsertVideos, tagPending, saveQueries } from "../ingest.js";
import { learnFromImpression, safeTags } from "../learner.js";
import { itemFromUrl, sourceStatus, SOURCES } from "../sources/index.js";
import { aiStatus } from "../ai/claude.js";
import { youtubeUnitsUsed } from "../sources/youtube.js";
import { discoveryState } from "../ingest.js";
import { insightsRouter } from "./insights.js";
import { publicVideo } from "../videoView.js";
import { getLibrary, setLiked } from "../library.js";
import { serveMedia, mediaStats } from "../media.js";
import { apifyEnabled, apifyRunsToday } from "../sources/apify.js";

export const apiRouter = Router();

apiRouter.get("/health", (_req, res) => {
  res.json({
    ok: true,
    ai: aiStatus(),
    sources: sourceStatus(),
    catalog: q.get("SELECT COUNT(*) AS n FROM videos")?.n || 0,
    catalogBySource: Object.fromEntries(q.all("SELECT source, COUNT(*) AS n FROM videos GROUP BY source").map((r) => [r.source, r.n])),
    discoveryProvider: !!config.discoveryProviderUrl,
    // True when at least one automated discovery path exists; otherwise the feed is fed by pasted links.
    discoveryReady: !!config.youtubeApiKey || !!config.discoveryProviderUrl || apifyEnabled(),
    youtubeQuota: config.youtubeApiKey ? { used: youtubeUnitsUsed(), budget: config.youtubeDailyUnits } : null,
    apify: apifyEnabled() ? { runsToday: apifyRunsToday(), dailyBudget: config.apifyDailyRuns } : null,
    media: mediaStats(),
    startTimes: startTimes(),
    promotions: promotionStats(),
    ...discoveryState(),
  });
});

// Clip files are fetched by <video> elements, which cannot send the app's bearer token.
apiRouter.get("/media/:id", (req, res, next) => serveMedia(req, res).catch(next));

apiRouter.use(requireAuth);

/* ---------------------------------- onboarding ---------------------------------- */

apiRouter.get("/onboarding/chips", (_req, res) => {
  res.json({ chips: CHIPS });
});

apiRouter.post("/onboarding", async (req, res) => {
  const text = String(req.body?.text || "").slice(0, 4000);
  const chips = Array.isArray(req.body?.chips) ? req.body.chips.map(String).slice(0, 30) : [];
  if (text.trim().length < 3 && chips.length === 0) return res.status(400).json({ error: "tell us at least one thing you love" });
  track(req.user.id, "onboarding", { text, chips });
  const profile = await onboard(req.user.id, { text, chips });
  res.json({ profile });
});

/* ------------------------------------- feed ------------------------------------- */

apiRouter.get("/feed", async (req, res) => {
  const userId = req.user.id;
  const size = Math.min(12, Number(req.query.n) || config.ranking.batchSize);
  let candidates = unseenCandidates(userId);
  if (candidates.length < config.ranking.minPool) {
    // Pool is thin: discover synchronously (bounded) so the feed never runs dry.
    await Promise.race([runDiscovery(userId, { limit: 3, staleMs: 0 }), sleep(12000)]);
    candidates = unseenCandidates(userId);
  }
  // The first request of a session opens with whatever is being promoted; the ranked feed follows.
  const opening = req.query.start === "1" ? openingItems(userId) : [];
  const featured = new Set(opening.map((i) => i.id));
  const items = [...opening, ...serveBatch(userId, candidates.filter((v) => !featured.has(v.id)), size)];
  // At most one member's sponsored clip per batch, a few clips in, and always labelled.
  if (items.length >= 4) {
    const ad = sponsoredItem(userId, new Set(items.map((i) => i.id)));
    if (ad) items.splice(3, 0, ad);
  }
  res.json({ items, mode: getVibe(userId), poolSize: candidates.length, discovering: candidates.length < config.ranking.minPool, discoveryReady: !!config.youtubeApiKey || !!config.discoveryProviderUrl || apifyEnabled() });
});

/** The vibe modes, and which one this viewer has on. */
apiRouter.get("/feed/mode", (req, res) => res.json({ mode: getVibe(req.user.id), modes: vibeList() }));

/**
 * Switch vibe mode: { mode, queue: [impressionId…] }. Like steering, `queue` is what the player has
 * loaded after the current clip; the response's `queue` replaces it.
 */
apiRouter.post("/feed/mode", (req, res) => {
  try {
    const b = req.body || {};
    track(req.user.id, "vibe", { mode: String(b.mode || "") });
    res.json(switchVibe(req.user.id, { mode: String(b.mode || ""), queue: Array.isArray(b.queue) ? b.queue : [] }));
  } catch (e) {
    if (e instanceof SteerError) return res.status(400).json({ error: e.message });
    throw e;
  }
});

/** The explanation recorded when this clip was served (the Why panel, as it was). */
apiRouter.get("/feed/why/:impressionId", (req, res) => {
  const why = storedWhy(req.user.id, req.params.impressionId);
  if (!why) return res.status(404).json({ error: "unknown clip" });
  res.json({ why });
});

/* ------------------------------------ saved ------------------------------------- */

apiRouter.get("/saved", (req, res) => res.json(listSaved(req.user.id, { limit: Number(req.query.n) || 60 })));

/** Open saved clips in the player: { ids: [videoId…] } in the order to play them. */
apiRouter.post("/saved/play", (req, res) => res.json({ items: playSaved(req.user.id, Array.isArray(req.body?.ids) ? req.body.ids : []) }));

/** Remove from the collection by clip id (the Saved grid). In the player, the "unsave" event does this. */
apiRouter.delete("/saved/:videoId", (req, res) => {
  try {
    track(req.user.id, "unsave", { videoId: req.params.videoId });
    res.json(unsaveClip(req.user.id, { videoId: req.params.videoId }));
  } catch (e) {
    if (e instanceof SaveError) return res.status(400).json({ error: e.message });
    throw e;
  }
});

/* ------------------------------------ events ------------------------------------ */

/**
 * Body: { impressionId, type, ... }
 *  progress  { watchedMs, durationMs, replays }       — sent every ~2s while the clip is on screen
 *  like / unlike / share / hide / skip
 *  finish    { watchedMs, durationMs, replays, skipped } — card left the screen; triggers learning
 */
apiRouter.post("/events", async (req, res) => {
  const userId = req.user.id;
  const { impressionId, type } = req.body || {};
  const imp = impressionId ? q.get("SELECT * FROM impressions WHERE id = ? AND user_id = ?", impressionId, userId) : null;
  if (!imp) return res.status(404).json({ error: "unknown impression" });
  q.run("INSERT INTO events (user_id, impression_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)", userId, impressionId, String(type), JSON.stringify(req.body), now());

  const b = req.body;
  const startMs = Math.round(Number(b.startMs) || 0);
  if (startMs > 0 && startMs < 120000 && !imp.start_ms) q.run("UPDATE impressions SET start_ms = ? WHERE id = ?", startMs, imp.id);
  const watched = Math.max(imp.watched_ms, Math.min(10 * 60e3, Number(b.watchedMs) || 0));
  const duration = Number(b.durationMs) > 0 ? Number(b.durationMs) : imp.duration_ms;
  const replays = Math.max(imp.replays, Number(b.replays) || 0);

  switch (type) {
    case "progress":
      q.run("UPDATE impressions SET watched_ms = ?, duration_ms = ?, replays = ?, updated_at = ? WHERE id = ?", watched, duration, replays, now(), imp.id);
      return res.json({ ok: true });
    case "like":
    case "unlike":
      setLiked(userId, imp.video_id, type === "like");
      return res.json({ ok: true });
    case "share":
      q.run("UPDATE impressions SET shared = 1, updated_at = ? WHERE id = ?", now(), imp.id);
      return res.json({ ok: true });
    case "save":
    case "unsave": {
      // Saved clips are a collection and a learning signal: a save counts like a strong like.
      track(userId, type, { videoId: imp.video_id });
      const out = type === "save" ? saveClip(userId, imp.id) : unsaveClip(userId, { impressionId: imp.id });
      return res.json({ ok: true, ...out });
    }
    case "cta":
      // A tap on a promoted clip's channel link. Already recorded in the event log above.
      return res.json({ ok: true });
    case "broken":
      // The player could not play this clip. Close the impression at a neutral score: an
      // unplayable clip says nothing about the viewer's taste, and they will not be served it
      // again. Only a definitive platform verdict (removed, private, embedding disabled) retires
      // it for everyone (tagged = 2 keeps it out of every feed and search); a vague player error
      // can be one person's network or blocker.
      if (b.definitive === true) q.run("UPDATE videos SET tagged = 2 WHERE id = ?", imp.video_id);
      q.run("UPDATE impressions SET finalized = 1, score = 0, updated_at = ? WHERE id = ?", now(), imp.id);
      return res.json({ ok: true });
    case "hide":
      q.run("UPDATE impressions SET hidden = 1, updated_at = ? WHERE id = ?", now(), imp.id);
      break; // fall through to learning below
    case "skip":
    case "finish":
      q.run("UPDATE impressions SET watched_ms = ?, duration_ms = ?, replays = ?, skipped = ?, updated_at = ? WHERE id = ?",
        watched, duration, replays, b.skipped || type === "skip" ? 1 : 0, now(), imp.id);
      break;
    default:
      return res.status(400).json({ error: "unknown event type" });
  }

  // Learning step (hide / skip / finish). Idempotent per impression.
  const fresh = q.get("SELECT * FROM impressions WHERE id = ?", imp.id);
  if (fresh.finalized) return res.json({ ok: true, learned: null });
  // A promoted clip was not the viewer's choice, so watching it says nothing about their taste.
  if (isPromoImpression(fresh)) { q.run("UPDATE impressions SET finalized = 1, score = 0, updated_at = ? WHERE id = ?", now(), fresh.id); return res.json({ ok: true, learned: null }); }
  const video = q.get("SELECT * FROM videos WHERE id = ?", fresh.video_id);
  const learned = learnFromImpression(userId, fresh, video);
  let synth = null;
  try {
    synth = await maybeResynthesize(userId);
  } catch (e) {
    console.warn("[resynth]", e.message);
  }
  res.json({ ok: true, learned: { score: round(learned.score), deltas: learned.deltas.slice(0, 4).map((d) => ({ ...d, delta: round(d.delta), weight: round(d.weight) })) }, synth });
});

apiRouter.get("/library", (req, res) => res.json(getLibrary(req.user.id)));

apiRouter.use(insightsRouter);

/* ------------------------------------ profile ----------------------------------- */

apiRouter.get("/profile", (req, res) => res.json({ profile: getProfile(req.user.id) }));

apiRouter.post("/profile/refresh", async (req, res) => {
  track(req.user.id, "retune", {});
  const synth = await maybeResynthesize(req.user.id, { force: true });
  res.json({ synth, profile: getProfile(req.user.id) });
});

apiRouter.post("/profile/interest", (req, res) => {
  // Manual nudge from the profile screen: { tag, action: 'boost' | 'mute' | 'remove' }.
  // Each acts on the topic as a whole, whatever names it is stored under.
  const tag = String(req.body?.tag || "");
  const action = String(req.body?.action || "");
  if (!tag) return res.status(400).json({ error: "tag required" });
  if (action === "remove") removeTopic(req.user.id, tag);
  else if (action === "boost") boostTopic(req.user.id, tag);
  else if (action === "mute") muteTopic(req.user.id, tag);
  else return res.status(400).json({ error: "unknown action" });
  track(req.user.id, "interest", { tag, action });
  res.json({ profile: getProfile(req.user.id) });
});

/**
 * Steer from the player's Why panel: { impressionId, tag, direction: 'more' | 'less', queue: [impressionId…] }.
 * `queue` is what the player has loaded after the current clip; the response's `queue` replaces it.
 * Pass replan: false to record the preference without touching a list (the search player).
 */
apiRouter.post("/feed/steer", (req, res) => {
  try {
    const b = req.body || {};
    track(req.user.id, "steer", { tag: String(b.tag || ""), direction: String(b.direction || "") });
    res.json(steerFeed(req.user.id, { impressionId: b.impressionId, tag: String(b.tag || ""), direction: String(b.direction || ""), queue: Array.isArray(b.queue) ? b.queue : [], replan: b.replan !== false }));
  } catch (e) {
    if (e instanceof SteerError) return res.status(400).json({ error: e.message });
    throw e;
  }
});

/* ------------------------------------- import ----------------------------------- */

/** Paste TikTok / Instagram / YouTube links to add them to the catalog (and your queries). */
apiRouter.post("/import", async (req, res) => {
  const urls = Array.isArray(req.body?.urls) ? req.body.urls : String(req.body?.text || "").split(/\s+/);
  const items = [];
  for (const u of urls) {
    const it = itemFromUrl(String(u));
    if (it) items.push(it);
  }
  track(req.user.id, "import", { links: urls.map(String).filter(Boolean).slice(0, 50), supported: items.length });
  if (!items.length) return res.status(400).json({ error: "no supported links found" });
  const enriched = await Promise.all(items.map((it) => (SOURCES[it.source].enrich ? SOURCES[it.source].enrich(it) : it)));
  const fresh = upsertVideos(enriched);
  await tagPending(fresh);
  res.json({ added: fresh.length, total: enriched.length });
});

/* ----------------------------- feedback and referrals ---------------------------- */

/** Anything a member wants the owner to know: what to fix, what to add. */
apiRouter.post("/feedback", (req, res) => {
  const text = String(req.body?.text || "").trim().slice(0, 2000);
  if (text.length < 3) return res.status(400).json({ error: "write a few words first" });
  track(req.user.id, "feedback", { text });
  res.json({ ok: true });
});

/** The member's ten invite links, who has joined through them, and the ad they have earned. */
apiRouter.get("/referrals", (req, res) => res.json(referralState(req.user.id)));

/** Use an earned ad: { url } is the YouTube Short to promote. It runs once the owner approves it. */
apiRouter.post("/referrals/ad", async (req, res) => {
  try {
    const url = String(req.body?.url || "").trim().slice(0, 300);
    track(req.user.id, "ad_submit", { url });
    await submitAd(req.user.id, url);
    res.json(referralState(req.user.id));
  } catch (e) {
    if (e instanceof AdError) return res.status(400).json({ error: e.message });
    throw e;
  }
});

apiRouter.use("/admin", adminRouter);

apiRouter.post("/queries", (req, res) => {
  saveQueries(req.user.id, req.body?.queries || {});
  runDiscovery(req.user.id, { limit: 6, staleMs: 0 }).catch(() => {});
  res.json({ ok: true });
});

/* ----------------------------------- helpers ------------------------------------ */

const round = (x) => Math.round(x * 1000) / 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const CHIPS = [
  "skateboarding", "basketball", "soccer", "fitness", "mma", "climbing", "surfing", "running",
  "cooking", "street-food", "coffee", "travel", "nature", "animals", "cars", "aviation",
  "science", "space", "engineering", "programming", "ai", "gadgets", "gaming", "anime",
  "music", "guitar", "hip-hop", "edm", "dance", "comedy", "satisfying", "art", "design",
  "photography", "fashion", "diy", "history", "philosophy", "psychology", "productivity",
  "business", "finance", "books", "chess", "magic", "extreme-sports", "life-hacks",
];

/** Median and slow-tail time-to-first-frame per platform over recent impressions, from real browsers. */
function startTimes() {
  const rows = q.all(`SELECT v.source, i.start_ms, i.watched_ms FROM impressions i JOIN videos v ON v.id = i.video_id
    WHERE i.served_at > ? AND (i.start_ms > 0 OR i.finalized = 1) ORDER BY i.served_at DESC LIMIT 600`, now() - 6 * 3600e3);
  const by = {};
  for (const r of rows) {
    const e = (by[r.source] ||= { times: [], neverStarted: 0 });
    if (r.start_ms > 0) e.times.push(r.start_ms); else e.neverStarted++;
  }
  const pick = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : null;
  return Object.fromEntries(Object.entries(by).map(([src, e]) => {
    const t = e.times.sort((a, b) => a - b);
    return [src, { clips: t.length, medianMs: pick(t, 0.5), p90Ms: pick(t, 0.9), neverStarted: e.neverStarted }];
  }));
}

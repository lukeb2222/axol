// Reels-style personalized ranking for the main feed.
//
// Modelled on what Instagram has said publicly about Reels and Explore (sources in
// docs/ranking.md): predict how much this viewer will engage with each candidate clip, add a
// global quality signal and freshness, take off for clips already shown, then re-rank for
// diversity and reserve a few slots for exploration.
//
// Everything that decides an order is a pure function of its inputs (plus an injectable RNG),
// so it can be tested deterministically. Only loadSignals() and rankForUser() touch the database.
import { q } from "./db.js";
import { RANKING } from "./rankingConfig.js";
import { safeTags, clamp } from "./learner.js";
import { scoreVideo, loadUserModel, DISCOVERY_LABEL } from "./ranker.js";
import { topicKey, steerableTopics, isFormatTag } from "./topics.js";

const DAY = 86400e3;

/* --------------------------------------- helpers --------------------------------------- */

/** Seeded PRNG (mulberry32). Same seed, same sequence. */
export function seededRng(seed = 1) {
  let a = (Number(seed) >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Exponential decay: what `score`, last updated at `updatedAt`, is worth at `at`. */
export function decayed(score, updatedAt, at = Date.now(), halfLifeDays = RANKING.affinity.halfLifeDays) {
  const ageDays = Math.max(0, (at - (updatedAt || at)) / DAY);
  return score * Math.pow(0.5, ageDays / halfLifeDays);
}

/** The keys a clip trains and is scored on: its creator, main topic and top tags. */
export function clipKeys(video, cfg = RANKING) {
  const tags = safeTags(video.tags_json).slice().sort((a, b) => (b.relevance ?? 1) - (a.relevance ?? 1));
  const main = steerableTopics(tags, { max: 1, minRelevance: 0 })[0]?.tag || tags[0]?.tag || "";
  return {
    creator: (video.creator || "").trim().toLowerCase(),
    topic: main ? topicKey(main) : "",
    // Format and vibe tags ("pov", "compilation") are on clips of every subject, so they say little
    // about taste. They still train and score, at a fraction of their relevance.
    tags: tags.slice(0, cfg.affinity.tagsPerClip)
      .map((t) => ({ key: topicKey(t.tag), relevance: (t.relevance ?? 1) * (isFormatTag(t.tag) ? cfg.affinity.formatTagFactor : 1) }))
      .filter((t) => t.key),
  };
}

/* ------------------------------------ event values ------------------------------------- */

/**
 * What one engagement event says about the viewer's taste for that clip, as a signed number.
 * A "view" carries watch time, completion, rewatches and whether it was a quick skip.
 */
export function eventValue(evt, cfg = RANKING) {
  const V = cfg.eventValue;
  switch (evt.type) {
    case "view": {
      const quick = evt.quickSkip ?? ((evt.watchedMs ?? 0) < V.quickSkipMs);
      if (quick) return V.quickSkip;
      const completion = clamp(evt.completion ?? 0, 0, 1);
      const rewatches = Math.min(V.maxRewatches, Math.max(0, evt.rewatches || 0));
      return V.watch * (completion - V.neutralCompletion) + V.rewatch * rewatches;
    }
    case "like": return V.like;
    case "unlike": return -V.like;
    case "save": return V.save;
    case "unsave": return -V.save;
    case "share": return V.share;
    case "copy_link": return V.copyLink;
    case "hide": return V.hide;
    case "laugh": return V.laugh;
    default: return 0;
  }
}

/* --------------------------------------- scoring --------------------------------------- */

/** Bayesian-smoothed engagement rates for a clip, and one quality number built from them. */
export function clipQuality(stats, cfg = RANKING) {
  const Q = cfg.quality;
  const views = stats?.views || 0;
  const k = Q.priorViews;
  const rate = (sum, prior) => (sum + prior * k) / (views + k);
  const rates = {
    completion: rate(stats?.completion_sum || 0, Q.prior.completion),
    like: rate(stats?.likes || 0, Q.prior.like),
    share: rate(stats?.shares || 0, Q.prior.share),
    save: rate(stats?.saves || 0, Q.prior.save),
    quickSkip: rate(stats?.quick_skips || 0, Q.prior.quickSkip),
    hide: rate(stats?.hides || 0, Q.prior.hide),
    laugh: rate(stats?.laughs || 0, Q.prior.laugh),
  };
  // Weighted average of each rate's lift over its prior, so quality stays roughly in -1..2.
  let sum = 0, norm = 0;
  for (const [name, w] of Object.entries(Q.weights)) {
    sum += w * clamp((rates[name] - Q.prior[name]) / Q.prior[name], -1, Q.maxLift);
    norm += Math.abs(w);
  }
  return { views, rates, quality: norm ? sum / norm : 0 };
}

/** 0..1: how readily this viewer laughs, from their laughs per view. */
export function viewerHumor(laughs, views, cfg = RANKING) {
  const H = cfg.humor;
  return clamp(((laughs || 0) / ((views || 0) + H.priorViews)) / H.fullRate, 0, 1);
}

/** 0..1: how funny a clip is, from how often viewers laughed at it, or its tags before anyone has. */
export function clipFunniness(video, stats, cfg = RANKING) {
  const laughs = stats?.laughs || 0;
  if (laughs > 0) {
    const { rates } = clipQuality(stats, cfg);
    const lift = (rates.laugh - cfg.quality.prior.laugh) / cfg.quality.prior.laugh;
    return clamp(lift / cfg.quality.maxLift, 0, 1);
  }
  const words = new Set(safeTags(video.tags_json).flatMap((t) => String(t.tag).toLowerCase().split(/[^a-z]+/)));
  return cfg.humor.tags.some((w) => words.has(w)) ? cfg.humor.taggedFunny : 0;
}

/** Popularity for cold start: how much a clip has been watched, scaled by how well it did. */
export function popularity(stats, cfg = RANKING) {
  const { views, quality } = clipQuality(stats, cfg);
  return Math.log1p(views) / Math.log1p(100) * (1 + clamp(quality, -1, 2)) / 2;
}

const squash = (x, cfg) => Math.tanh(x / cfg.affinity.scale);
const topicEventsOf = (ctx, topic) => (topic ? (ctx.topicEvents?.get(topic) || 0) : 0);
/** -1..1 from a topic's recent events: their mean value, shrunk toward 0 when there are few. A typical run of low watches gives about -0.6. */
export function recentSignal(r) {
  if (!r || !r.n) return 0;
  return Math.tanh((3 * r.sum) / (r.n + 1));
}

/**
 * Score one candidate for one viewer. `user` = { affinity: Map("kind:key" -> {score, positive}),
 * events, interest: (video) -> {match, why} | null }. Returns null for clips the viewer muted.
 */
export function scoreCandidate(video, user, ctx = {}, cfg = RANKING) {
  const W = cfg.weights;
  const at = ctx.now ?? Date.now();
  const rand = ctx.rand || Math.random;
  const interest = user.interest ? user.interest(video) : { match: 0, why: null };
  if (interest === null) return null; // muted topic
  const keys = clipKeys(video, cfg);
  const aff = (kind, key) => (key ? user.affinity.get(`${kind}:${key}`) : null);
  const creatorA = aff("creator", keys.creator);
  const topicA = aff("topic", keys.topic);
  let tagSum = 0, relSum = 0;
  for (const t of keys.tags) { tagSum += squash(aff("tag", t.key)?.score || 0, cfg) * t.relevance; relSum += t.relevance; }

  // Personalization fades in over the first coldStart.events events; popularity fades out.
  const warm = clamp((user.events || 0) / cfg.coldStart.events, 0, 1);
  const stats = ctx.stats?.get(video.id);
  const { quality } = clipQuality(stats, cfg);
  // A bad recent run on this topic turns down everything long-term that says they like it.
  const recent = recentSignal(ctx.recent?.get(keys.topic));
  const gate = (x) => (x > 0 ? x * (1 + Math.min(0, recent)) : x);
  const parts = {
    creator: gate(warm * W.creatorAffinity * squash(creatorA?.score || 0, cfg)),
    topic: gate(warm * W.topicAffinity * squash(topicA?.score || 0, cfg)),
    tags: gate(warm * W.tagAffinity * (relSum ? tagSum / relSum : 0)),
    interest: gate(W.statedInterest * clamp(interest.match || 0, -2, 2)),
    quality: W.quality * quality,
    popularity: (1 - warm) * cfg.coldStart.popularity * popularity(stats, cfg),
    freshness: W.freshness * Math.pow(0.5, Math.max(0, (at - (video.created_at || at)) / DAY) / cfg.freshnessHalfLifeDays),
    seen: -W.seenPenalty * (ctx.seen?.get(video.id) || 0),
    // What the viewer did with this topic in their last ~16 events. Long-term affinity is
    // slow to turn; this lets "I'm done with soccer" (a run of quick swipes) show up today.
    recent: W.recentTopic * recent,
    // Optimism under uncertainty: a topic the viewer has hardly been shown might be a love.
    uncertainty: W.uncertainty / Math.sqrt(1 + topicEventsOf(ctx, keys.topic)),
    instant: video.media_file ? W.instant : 0,
    // "The amount of times you laugh": the more often a viewer laughs, the more clips that make
    // people laugh are worth to them. Zero for anyone who never uses the laugh feature.
    humor: W.humor * (user.humor || 0) * (user.humor ? clipFunniness(video, stats, cfg) : 0),
    noise: W.noise * (rand() - 0.5),
  };
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  // New to the viewer = they have barely watched anything on this clip's main topic. (Judging by
  // any tag at all made almost nothing "new" after a few views, since broad and format tags are
  // on everything.)
  const topicEvents = topicEventsOf(ctx, keys.topic);
  const isNew = topicEvents < cfg.exploration.minTopicEvents;
  // Still worth testing: not already a clear love or a clear dislike.
  const settled = Math.abs(squash(topicA?.score || 0, cfg)) >= cfg.exploration.settledAffinity;
  const underExposed = (stats?.views || 0) < cfg.exploration.underExposedViews;
  return { video, total, parts, keys, isNew, settled, topicEvents, underExposed, laughs: stats?.laughs || 0, why: interest.why, creatorAffinity: creatorA };
}

/* ------------------------------------ re-ranking --------------------------------------- */

/** How many items at the end of `list` share `key`'s value. */
function runLength(list, get, value) {
  if (!value) return 0;
  let n = 0;
  for (let i = list.length - 1; i >= 0 && get(list[i]) === value; i--) n++;
  return n;
}

/** Would appending `item` to `picked` break the no-long-runs rule? */
export function breaksRun(picked, item, { maxSameCreatorInRow, maxSameTopicInRow }) {
  return runLength(picked, (x) => x.keys.creator, item.keys.creator) >= maxSameCreatorInRow
    || runLength(picked, (x) => x.keys.topic, item.keys.topic) >= maxSameTopicInRow;
}

/**
 * Greedy diversity re-rank: walk the score order, and whenever the next-best clip would make
 * a run longer than allowed, take the best clip within `window` that doesn't. If nothing
 * qualifies the best clip goes in anyway (a thin catalog shouldn't empty the feed).
 */
export function diversify(scored, size, rules = RANKING.diversity, startWith = []) {
  const pool = [...scored].sort((a, b) => b.total - a.total);
  const picked = [...startWith];
  const out = [];
  while (out.length < size && pool.length) {
    let idx = pool.findIndex((c, i) => i < (rules.window || 60) && !breaksRun(picked, c, rules));
    if (idx < 0) idx = 0;
    const [c] = pool.splice(idx, 1);
    picked.push(c); out.push(c);
  }
  return out;
}

/** Positions (0-based) that become exploration slots in a batch of `size`. Deterministic per rng. */
export function explorationSlots(size, rng, cfg = RANKING, { cold = false } = {}) {
  const E = cfg.exploration;
  const rate = cold ? E.coldRate : E.rate;
  const max = Math.floor(size * (cold ? E.coldMaxShare : E.maxShare));
  const slots = [];
  for (let i = E.firstSlot; i < size && slots.length < max; i++) if (rng() < rate) slots.push(i);
  return slots;
}

/**
 * Final batch: the exploitation list from diversify(), with exploration picks dropped into the
 * slots explorationSlots() chose. Each exploration pick is the best clip of the topic the viewer has
 * tried least (new topics, then undecided ones, then clips few people have seen), still subject to
 * the no-long-runs rule.
 */
export function assembleBatch(scored, size, { rng = Math.random, rules = RANKING.diversity, cfg = RANKING, cold = false } = {}) {
  const slots = new Set(explorationSlots(size, rng, cfg, { cold }));
  // Topics the viewer has barely seen come first, then topics that are still undecided (neither a
  // clear love nor a clear dislike) for a re-test, then clips few people have seen.
  const fresh = scored.filter((c) => c.isNew);
  const open = scored.filter((c) => c.keys?.topic && c.settled === false);
  const explorePool = fresh.length ? fresh : open.length ? open : scored.filter((c) => c.underExposed);
  const exploreIds = new Set();
  const exploredTopics = new Map();
  const picked = [];
  let rest = [...scored];
  for (let pos = 0; pos < size && (rest.length || explorePool.length); pos++) {
    let choice = null;
    if (slots.has(pos)) {
      const options = explorePool.filter((c) => !exploreIds.has(c.video.id) && rest.includes(c) && !breaksRun(picked, c, rules));
      if (options.length) {
        // Try the least-tried topic (ties broken at random), with its best clip, so exploration
        // actually covers new ground instead of re-testing whatever already scores well.
        const tries = (c) => (c.topicEvents || 0) + (exploredTopics.get(c.keys?.topic) || 0);
        const fewest = Math.min(...options.map(tries));
        const topics = [...new Set(options.filter((c) => tries(c) === fewest).map((c) => c.keys?.topic))];
        const topic = topics[Math.floor(rng() * topics.length)];
        const best = options.filter((c) => c.keys?.topic === topic).sort((a, b) => b.total - a.total)[0];
        choice = { ...best, explored: true };
        exploreIds.add(choice.video.id);
        exploredTopics.set(topic, (exploredTopics.get(topic) || 0) + 1);
      }
    }
    if (!choice) {
      const [next] = diversify(rest, 1, rules, picked);
      if (!next) break;
      choice = next;
    }
    picked.push(choice);
    rest = rest.filter((c) => c.video.id !== choice.video.id);
  }
  return picked;
}

/* ------------------------------------ explanations ------------------------------------- */

/** Truthful "why am I seeing this" label for a ranked clip. */
export function explainPick(c) {
  const base = c.why || { kind: "discovery", label: DISCOVERY_LABEL, topic: null, clipTopics: [], detail: "" };
  if (c.explored) {
    return { ...base, kind: "discovery", label: DISCOVERY_LABEL, topic: null,
      detail: "This is a test pick: something you haven't seen much of. How long you watch tells axol whether to show more." };
  }
  // Creator affinity is the biggest single reason, and it comes from real positive engagement.
  const a = c.creatorAffinity;
  const biggest = Object.entries(c.parts).sort((x, y) => y[1] - x[1])[0]?.[0];
  // Picked mainly because it made others laugh and this viewer laughs a lot. Only said when other
  // viewers really did laugh at it, not just because of a comedy tag.
  if (base.kind === "discovery" && biggest === "humor" && c.parts.humor >= 0.15 && c.laughs > 0) {
    return { ...base, kind: "laugh", label: "Because it made people laugh", topic: null,
      detail: `${c.laughs === 1 ? "Someone" : `${c.laughs} people`} laughed at this, and you laugh at clips like it.` };
  }
  if (base.kind === "discovery" && a && a.positive >= 2 && biggest === "creator" && c.video.creator) {
    return { ...base, kind: "creator", label: `Because you watch ${c.video.creator}`, topic: null,
      detail: `You've enjoyed ${a.positive} clips from ${c.video.creator} recently.` };
  }
  return base;
}

/* ---------------------------------------- data ----------------------------------------- */

/** Everything the scorer needs about a viewer and a candidate set, read in four queries. */
export function loadSignals(userId, candidates, at = Date.now(), cfg = RANKING) {
  const affinity = new Map();
  for (const r of q.all("SELECT kind, key, score, positive, updated_at FROM user_affinity WHERE user_id = ?", userId)) {
    affinity.set(`${r.kind}:${r.key}`, { score: decayed(r.score, r.updated_at, at, cfg.affinity.halfLifeDays), positive: r.positive });
  }
  const counts = q.get(`SELECT COUNT(*) AS n, SUM(CASE WHEN type = 'view' THEN 1 ELSE 0 END) AS views,
                               SUM(CASE WHEN type = 'laugh' THEN 1 ELSE 0 END) AS laughs
                        FROM engagement_events WHERE user_id = ? AND applied = 1`, userId) || {};
  const events = counts.n || 0;
  const humor = viewerHumor(counts.laughs, counts.views, cfg);
  const ids = candidates.map((v) => v.id);
  const stats = new Map();
  const seen = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const marks = chunk.map(() => "?").join(",");
    if (!chunk.length) continue;
    for (const r of q.all(`SELECT * FROM clip_stats WHERE video_id IN (${marks})`, ...chunk)) stats.set(r.video_id, r);
    for (const r of q.all(`SELECT video_id, COUNT(*) AS n FROM impressions WHERE user_id = ? AND video_id IN (${marks}) GROUP BY video_id`, userId, ...chunk)) seen.set(r.video_id, r.n);
  }
  const topicEvents = new Map();
  for (const r of q.all("SELECT key, events FROM user_affinity WHERE user_id = ? AND kind = 'topic'", userId)) topicEvents.set(r.key, r.events);
  // The viewer's most recent counted events per main topic, the newest weighing most (an event
  // counts half as much `halfLife` events later), so "recent" means the last few visits, not weeks.
  const recent = new Map();
  const rows = q.all(`SELECT e.value, v.tags_json, v.creator FROM engagement_events e JOIN videos v ON v.id = e.video_id
                      WHERE e.user_id = ? AND e.applied = 1 ORDER BY e.id DESC LIMIT ?`, userId, cfg.recent.events);
  rows.forEach((r, i) => {
    const { topic } = clipKeys(r, cfg);
    if (!topic) return;
    const w = Math.pow(0.5, i / cfg.recent.halfLife);
    const cur = recent.get(topic) || { sum: 0, n: 0 };
    cur.sum += w * r.value; cur.n += w;
    recent.set(topic, cur);
  });
  return { affinity, events, humor, stats, seen, topicEvents, recent };
}

/**
 * Rank `candidates` for a viewer and return `size` picks, each { video, total, why, explanation,
 * parts }. Drop-in for ranker.rankBatch in the main feed.
 */
export function rankForUser(userId, candidates, size, { rand = Math.random, now: at = Date.now(), cfg = RANKING } = {}) {
  const model = loadUserModel(userId);
  const sig = loadSignals(userId, candidates, at, cfg);
  const user = {
    affinity: sig.affinity,
    events: sig.events,
    humor: sig.humor,
    // The existing interest model (onboarding answers, searches, More/Less, learned tags) is one
    // term of the score, and its truthful explanation is reused. Its noise is turned off here.
    interest: (v) => {
      const s = scoreVideo(v, model, { rand: () => 0.5 });
      return s ? { match: s.match, why: s.why } : null;
    },
  };
  const ctx = { now: at, rand, stats: sig.stats, seen: sig.seen, topicEvents: sig.topicEvents, recent: sig.recent };
  const scored = [];
  for (const v of candidates) {
    const s = scoreCandidate(v, user, ctx, cfg);
    if (s) scored.push(s);
  }
  // Explore harder for new viewers, and for viewers whose recent views have mostly gone badly:
  // whatever we think they like is not landing right now.
  let recentSum = 0, recentN = 0;
  for (const r of sig.recent.values()) { recentSum += r.sum; recentN += r.n; }
  const bored = recentN >= cfg.recent.boredAfter && recentSum / recentN < 0;
  const cold = sig.events < cfg.coldStart.events || bored;
  const rules = { ...cfg.diversity, maxSameTopicInRow: cold ? cfg.diversity.coldStartMaxSameTopicInRow : cfg.diversity.maxSameTopicInRow };
  return assembleBatch(scored, size, { rng: rand, rules, cfg, cold }).map((c) => {
    const why = explainPick(c);
    return { ...c, why, explanation: why.label, explore: c.explored ? 1 : 0, match: c.parts.interest };
  });
}

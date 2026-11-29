// Feed accuracy simulator. Test and evaluation code only: nothing here ships in the product.
//
// It drives the REAL feed path, over HTTP, the way the app does:
//   GET  /api/feed            -> serveBatch -> the configured ranker
//   POST /api/events          -> finish / like / share / hide / laugh beacons -> learnFromImpression
//   POST /api/engagement      -> the same beacons mapped by the web client's engagementFromBeacon
// against a synthetic catalog and simulated viewers whose true taste is known, so we can measure
// how often the feed shows them what they actually love.
//
// The caller must set AXOL_DB_PATH=":memory:" and AXOL_DISABLE_AI=1 before importing this file.
import express from "express";
import { db, q } from "../../src/db.js";
import { config } from "../../src/config.js";
import { apiRouter } from "../../src/routes/api.js";
import { createSession } from "../../src/auth.js";
import { engagementFromBeacon } from "../../../web/src/lib/engagement.js";

const DAY = 86400e3;
const T = (pairs) => JSON.stringify(pairs.map(([tag, relevance]) => ({ tag, relevance })));

/* --------------------------------------------------------------------------- randomness */

export function rng(seed) {
  let a = (seed >>> 0) || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  next.pick = (list) => list[Math.floor(next() * list.length)];
  return next;
}

/* ------------------------------------------------------------------------------ catalog */

// Topic -> sub-topic tags, a broad tag shared with sibling topics, and whether clips are jokes.
export const TOPICS = {
  skateboarding: { subs: ["skate-tricks", "street-skating", "skatepark"], broad: "extreme-sports" },
  motocross: { subs: ["motocross-big-air", "motocross-racing", "dirt-bike"], broad: "extreme-sports" },
  basketball: { subs: ["ball-handling", "dunks", "nba-highlights"], broad: "sports" },
  soccer: { subs: ["soccer-skills", "soccer-goals", "football-highlights"], broad: "sports" },
  cooking: { subs: ["recipes", "street-food", "baking"], broad: "food" },
  coffee: { subs: ["espresso", "latte-art", "coffee-gear"], broad: "food" },
  "stand-up-comedy": { subs: ["stand-up", "crowd-work", "comedy-sketch"], broad: "comedy", funny: 0.8 },
  pranks: { subs: ["prank", "hidden-camera"], broad: "comedy", funny: 0.6 },
  cats: { subs: ["funny-cats", "kittens"], broad: "pets", funny: 0.4 },
  dogs: { subs: ["dog-tricks", "puppies"], broad: "pets", funny: 0.2 },
  "ai-tools": { subs: ["chatgpt", "productivity-apps", "coding"], broad: "tech" },
  gaming: { subs: ["minecraft", "speedrun", "esports"], broad: "gaming" },
  fitness: { subs: ["gym", "calisthenics", "weightlifting"], broad: "health" },
  woodworking: { subs: ["hand-tools", "furniture-making"], broad: "diy" },
  fashion: { subs: ["outfits", "streetwear"], broad: "style" },
};
const FORMATS = ["pov", "tutorial", "highlight", "compilation", "reaction"];

/**
 * A catalog of `perTopic` clips per topic. Each clip has hidden `quality` (some clips are just
 * better than others, for everyone) and `funny` (how likely it is to get a laugh).
 * Creators are Zipf-ish: a few prolific accounts per topic, a long tail of one-offs.
 */
export function makeCatalog({ perTopic = 40, seed = 1, now = Date.UTC(2026, 10, 28) } = {}) {
  const r = rng(seed);
  const clips = [];
  for (const [topic, t] of Object.entries(TOPICS)) {
    const creators = Array.from({ length: 6 }, (_, i) => `@${topic.replace(/-/g, "")}${i + 1}`);
    for (let i = 0; i < perTopic; i++) {
      const id = `${topic}-${i}`;
      const creator = r() < 0.6 ? creators[Math.min(5, Math.floor(-Math.log(1 - r()) * 1.3))] : `@${topic.replace(/-/g, "")}_${i}`;
      const sub = r.pick(t.subs);
      const tags = [[topic, 1], [sub, 0.7 + 0.3 * r()], [t.broad, 0.5 + 0.2 * r()]];
      if (r() < 0.6) tags.push([r.pick(FORMATS), 0.5 + 0.1 * r()]);
      if (t.funny && r() < t.funny) tags.push(["funny", 0.5]);
      const source = r() < 0.5 ? "youtube" : "tiktok";
      clips.push({
        id, source, external_id: `ext-${id}`, embed_kind: source, url: `https://example.test/${id}`,
        title: `${sub.replace(/-/g, " ")} #${i}`, creator, description: "", thumbnail: "",
        duration_ms: Math.round((8 + 50 * r()) * 1000), tags_json: T(tags), query: topic, tagged: 1,
        created_at: now - Math.floor(r() * 60) * DAY - i * 1000,
        media_file: source === "youtube" ? "" : `${id}.mp4`,
        // Hidden truth, not stored:
        topic, quality: r.normal() * 0.3, funny: t.funny ? (r() < t.funny ? 0.5 + 0.5 * r() : 0.1) : 0,
      });
    }
  }
  return clips;
}

const COLS = ["id", "source", "external_id", "embed_kind", "url", "title", "creator", "description", "thumbnail", "duration_ms", "tags_json", "query", "tagged", "created_at", "media_file"];
export function loadCatalog(clips) {
  const ins = db.prepare(`INSERT OR REPLACE INTO videos (${COLS.join(", ")}) VALUES (${COLS.map(() => "?").join(", ")})`);
  for (const c of clips) ins.run(...COLS.map((k) => c[k]));
}

/* ------------------------------------------------------------------------------ viewers */

/**
 * Personas: `taste` is the viewer's TRUE feeling per topic (-1..1, default 0), `stated` is what
 * they told onboarding (topic -> 0..1, stored the way onboarding stores it), `laughs` is how
 * readily they laugh at a funny clip they like (0..1, needs the camera feature on), and
 * `humor` how much a clip being funny adds to their taste for it, whatever its topic.
 * `drift` optionally replaces taste from a given session on.
 */
export const PERSONAS = {
  "says what they love": { taste: { skateboarding: 0.9, motocross: 0.8, cooking: -0.7 }, stated: { skateboarding: 0.9, motocross: 0.8 } },
  "loves what they didn't say": { taste: { basketball: 0.6, "stand-up-comedy": 0.9, cats: 0.8, fashion: -0.6 }, stated: { basketball: 0.8 }, laughs: 0.7 },
  "said one thing, watches another": { taste: { fitness: -0.4, gaming: 0.9, "ai-tools": 0.6 }, stated: { fitness: 0.9, "ai-tools": 0.5 } },
  "no onboarding": { taste: { coffee: 0.9, dogs: 0.8, pranks: -0.8 }, stated: {} },
  "laughs at anything funny": { taste: { basketball: 0.5 }, humor: 1.0, stated: { basketball: 0.6 }, laughs: 0.8 },
  "taste changes": { taste: { soccer: 0.9, woodworking: 0.1 }, stated: { soccer: 0.9 }, drift: { at: 6, taste: { soccer: -0.5, woodworking: 0.9 } } },
};
export const LOVED = 0.5;
export const DISLIKED = -0.35;

export function tasteAt(persona, session) {
  return persona.drift && session >= persona.drift.at ? persona.drift.taste : persona.taste;
}

/** The viewer's true feeling about one clip: its topic, plus how funny it is if they like funny. */
export function trueValue(clip, persona, session) {
  return (tasteAt(persona, session)[clip.topic] ?? 0) + (persona.humor || 0) * (clip.funny || 0);
}

/** How one viewer reacts to one clip: a full beacon sequence, as the player would send it. */
export function react(clip, persona, session, r) {
  const taste = trueValue(clip, persona, session);
  const u = taste + clip.quality + 0.25 * r.normal();
  const d = clip.duration_ms;
  const out = [];
  let watched, replays = 0;
  if (u < -0.45 && r() < 0.8) watched = 400 + 1400 * r();                 // swipe away within two seconds
  else {
    const p = 1 / (1 + Math.exp(-3 * (u - 0.1)));                          // 0..1
    watched = d * Math.max(0.05, Math.min(1, p * 1.05 + 0.1 * r.normal()));
    if (u > 0.75 && r() < 0.4) { replays = 1 + (r() < 0.3 ? 1 : 0); watched = d * (1 + replays * 0.8); }
  }
  if (u > 0.6 && r() < 0.35) out.push({ type: "like" });
  if (u > 0.9 && r() < 0.12) out.push({ type: "share" });
  if (persona.laughs && clip.funny && u > 0.3 && r() < persona.laughs * clip.funny) out.push({ type: "laugh" });
  if (u < -0.6 && r() < 0.15) out.push({ type: "hide" });
  else out.push({ type: watched < 2500 ? "skip" : "finish", watchedMs: Math.round(watched), durationMs: d, replays, skipped: watched < 2500 });
  return { events: out, watched, completion: Math.min(1, watched / d), taste };
}

/* ------------------------------------------------------------------------------- server */

export async function startServer() {
  const app = express();
  app.use(express.json({ limit: "256kb" }));
  app.use("/api", apiRouter);
  const server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (token, method, path, body) => {
    const res = await fetch(base + path, {
      method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok && res.status !== 400) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
    return json;
  };
  return { call, close: () => new Promise((ok) => server.close(ok)) };
}

let userN = 0;
export function makeUser(persona) {
  const id = `sim-${++userN}`;
  q.run("INSERT INTO users (id, email, password_hash, display_name, created_at) VALUES (?, ?, 'x', 'Sim', 0)", id, `${id}@axol.test`);
  q.run("INSERT INTO profiles (user_id, avoid_json, onboarded, updated_at) VALUES (?, '[]', 1, 0)", id);
  for (const [tag, w] of Object.entries(persona.stated || {})) {
    q.run("INSERT INTO interests (user_id, tag, weight, impressions, positive, origin, updated_at) VALUES (?, ?, ?, 0, 0, 'onboarding', 0)", id, tag, w * 2.5);
  }
  return { id, token: createSession(id) };
}

/** Wipe everything viewers did, so two engines can be compared on the same catalog. */
export function resetActivity() {
  for (const t of ["engagement_events", "clip_stats", "user_affinity", "events", "impressions", "interests", "source_affinity", "sessions", "profiles", "users"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch {}
  }
}

/* ---------------------------------------------------------------------------------- run */

/**
 * Run a population of viewers (every persona, `copies` of each) for `sessions` feed loads each,
 * round-robin, on one shared catalog and one engine. Returns per-persona, per-session results.
 */
export async function simulate({ engine = "reels", sessions = 12, copies = 3, seed = 7, catalogSeed = 1, personas = PERSONAS } = {}) {
  const realNow = Date.now;
  let clock = Date.UTC(2026, 10, 28, 12);
  Date.now = () => clock;
  const prevEngine = config.ranking.engine;
  config.ranking.engine = engine;
  try {
    resetActivity();
    const clips = makeCatalog({ seed: catalogSeed, now: clock });
    loadCatalog(clips);
    const byId = new Map(clips.map((c) => [c.id, c]));
    const r = rng(seed);
    const server = await startServer();
    const viewers = [];
    for (let k = 0; k < copies; k++) for (const [name, p] of Object.entries(personas)) viewers.push({ name, p, ...makeUser(p), log: [] });
    try {
      for (let s = 0; s < sessions; s++) {
        for (const v of viewers) {
          const feed = await server.call(v.token, "GET", "/feed?n=8");
          const items = (feed?.items || []).filter((it) => byId.has(it.id));
          const unseen = clips.filter((c) => !v.log.some((l) => l.id === c.id));
          const oracleHits = unseen.map((c) => trueValue(c, v.p, s)).sort((a, b) => b - a).slice(0, items.length).filter((t) => t >= LOVED).length;
          const session = { items: [], oracleHits };
          for (const it of items) {
            const clip = byId.get(it.id);
            const res = react(clip, v.p, s, r);
            for (const e of res.events) {
              const body = { impressionId: it.impressionId, ...e };
              await server.call(v.token, "POST", "/events", body);
              const mirrored = engagementFromBeacon(body, () => "share");
              if (mirrored) await server.call(v.token, "POST", "/engagement", { events: [mirrored] });
              clock += 500;
            }
            clock += Math.round(res.watched) + 1500;
            session.items.push({ id: clip.id, topic: clip.topic, taste: res.taste, completion: res.completion, reason: it.reason });
            v.log.push({ id: clip.id });
          }
          v.log.sessions = [...(v.log.sessions || []), session];
          clock += 5 * 60e3;
        }
        clock += 4 * 3600e3; // the next visit is a few hours later
      }
    } finally {
      await server.close();
    }
    return viewers.map((v) => ({ name: v.name, sessions: v.log.sessions }));
  } finally {
    Date.now = realNow;
    config.ranking.engine = prevEngine;
  }
}

/* ------------------------------------------------------------------------------ metrics */

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/**
 * Summaries per persona and overall, for session ranges:
 *   hit       share of served clips from a topic the viewer truly loves
 *   oracle    the same for a feed that knew their taste (the ceiling, given what's left unseen)
 *   miss      share from a topic they dislike
 *   watch     mean completion, capped at 1
 */
export function summarize(results, ranges = [[0, 2], [2, 6], [6, 12]]) {
  const by = new Map();
  for (const r of results) (by.get(r.name) || by.set(r.name, []).get(r.name)).push(r);
  const block = (list, [a, b]) => {
    const items = list.flatMap((r) => r.sessions.slice(a, b).flatMap((s) => s.items));
    const served = list.flatMap((r) => r.sessions.slice(a, b)).reduce((n, s) => n + s.items.length, 0);
    const oracle = list.flatMap((r) => r.sessions.slice(a, b)).reduce((n, s) => n + s.oracleHits, 0);
    return {
      hit: mean(items.map((i) => (i.taste >= LOVED ? 1 : 0))),
      oracle: served ? oracle / served : 0,
      miss: mean(items.map((i) => (i.taste <= DISLIKED ? 1 : 0))),
      watch: mean(items.map((i) => i.completion)),
      n: items.length,
    };
  };
  const out = {};
  for (const [name, list] of by) out[name] = ranges.map((rg) => ({ range: rg, ...block(list, rg) }));
  out.overall = ranges.map((rg) => ({ range: rg, ...block(results, rg) }));
  return out;
}

// Central configuration. Everything is optional; the app degrades gracefully.
import path from "node:path";
import { fileURLToPath } from "node:url";

import fs from "node:fs";

const here = path.dirname(fileURLToPath(import.meta.url));

// Load server/keys.env (KEY=value lines) without overriding real environment variables.
try {
  for (const line of fs.readFileSync(path.join(here, "..", "keys.env"), "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !m[2].startsWith("#") && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}

export const config = {
  // Entering this key once in the app makes the signed-in account the owner (see /api/admin/claim).
  adminKey: process.env.ADMIN_KEY || "",
  port: Number(process.env.PORT || 3000),
  dbPath: process.env.AXOL_DB_PATH || path.join(here, "..", "data", "axol.sqlite"),
  webDist: path.join(here, "..", "..", "web", "dist"),
  // Downloaded clip files live next to the database (so on the persistent volume in production).
  // AXOL_MEDIA_MAX_MB caps the disk they may use; least recently watched files are dropped first.
  mediaDir: process.env.AXOL_MEDIA_DIR || (process.env.AXOL_DB_PATH === ":memory:" ? "" : path.join(path.dirname(process.env.AXOL_DB_PATH || path.join(here, "..", "data", "axol.sqlite")), "media")),
  mediaMaxMb: Number(process.env.AXOL_MEDIA_MAX_MB ?? 350),
  // Where browsers reach this server directly (media is served from here, not through the web host).
  publicOrigin: (process.env.AXOL_PUBLIC_ORIGIN || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "")).replace(/\/$/, ""),

  // AI (Anthropic). When no credentials resolve, heuristics are used instead.
  model: process.env.AXOL_MODEL || "claude-opus-5-5",
  // Optional per-task overrides (default to AXOL_MODEL). Tagging is high-volume classification.
  modelTagger: process.env.AXOL_MODEL_TAGGER || process.env.AXOL_MODEL || "claude-opus-5-5",
  modelOnboarding: process.env.AXOL_MODEL_ONBOARDING || process.env.AXOL_MODEL || "claude-opus-5-5",
  // Hard monthly ceiling on AI spend, tracked from each response's token usage. When reached,
  // the app falls back to heuristics until the next calendar month.
  aiMonthlyUsd: Number(process.env.AXOL_AI_MONTHLY_USD || 10),
  aiDisabled: process.env.AXOL_DISABLE_AI === "1",

  // Content sources
  youtubeApiKey: process.env.YOUTUBE_API_KEY || "",
  // Daily YouTube Data API budget in quota units (Google's free tier is 10,000/day; search = 100, list = 1).
  youtubeDailyUnits: Number(process.env.YOUTUBE_DAILY_UNITS || 9000),
  // Pre-fill the catalog on boot so new users never see an empty feed. Set AXOL_WARMUP=0 to disable.
  warmup: process.env.AXOL_WARMUP !== "0",
  // Optional JSON endpoint that returns [{ "url": "https://www.tiktok.com/@x/video/123" }, ...]
  // for a query. Receives ?q=<query>&source=tiktok|instagram. Lets you plug in a licensed
  // discovery provider without changing app code.
  discoveryProviderUrl: process.env.AXOL_DISCOVERY_PROVIDER_URL || "",
  discoveryProviderToken: process.env.AXOL_DISCOVERY_PROVIDER_TOKEN || "",
  instagramOembedToken: process.env.IG_OEMBED_TOKEN || "",
  // Apify token enables automated TikTok and Instagram discovery (see sources/apify.js).
  apifyToken: process.env.APIFY_TOKEN || "",
  // Runs per day across TikTok + Instagram. 10/day is roughly $4-5/month, inside Apify's free credit.
  apifyDailyRuns: Number(process.env.APIFY_DAILY_RUNS || 10),
  // Have Apify download TikTok video files so they play in axol's own player. Set to 0 to embed only.
  apifyDownloadTikTok: process.env.APIFY_DOWNLOAD_TIKTOK !== "0",
  apifyVideoStore: process.env.APIFY_VIDEO_STORE || "axol-tiktok-videos",
  apifyMaxUsdPerRun: Number(process.env.APIFY_MAX_USD_PER_RUN || 0.5),

  // Learning hyper-parameters
  learning: {
    rate: 0.18,          // how fast a single view moves an interest weight
    maxWeight: 5,        // weights saturate here (soft ceiling)
    decay: 0.995,        // multiplicative decay applied to all weights per event
    neutralCompletion: 0.45, // watching 45% of a clip is "neutral"; more is positive
    quickSkipMs: 2500,   // leaving before this counts as a hard skip
    resynthEvery: 12,    // events between AI profile re-synthesis
  },

  ranking: {
    // Which ranker orders the main feed: "reels" (reelsRanker.js) or "classic" (ranker.js).
    // Set AXOL_RANKER=classic to fall back without a deploy of new code.
    engine: process.env.AXOL_RANKER === "classic" ? "classic" : "reels",
    batchSize: 8,
    exploreWeight: 0.35,
    freshnessWeight: 0.2,
    diversityPenalty: 0.3,
    noise: 0.08,
    instantBonus: 0.25,
    explainMinMatch: 0.25,  // below this, interest fit did not really pick the clip: call it discovery
    minPool: 12,         // trigger discovery when unseen pool is smaller than this
    queryCacheMs: 24 * 3600e3, // a query run by anyone within this window is not re-run for someone else
  },
};

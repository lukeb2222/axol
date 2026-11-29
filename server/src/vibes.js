// Vibe modes: a quick, reversible re-weighting of the feed for the mood the viewer is in.
//
// A mode never writes to the interest model. It only changes how the ranker weighs what it
// already knows, at ranking time:
//   - a bonus for clips whose tags carry the mode's format/vibe words ("tutorial", "satisfying"…),
//   - a multiplier on interest match and on the exploration (UCB) bonus,
//   - how often the batch gets a deliberate wild card.
// Switching back to "For you" therefore restores the exact feed the profile describes. The learner
// also discounts what a mode itself explains (see modeDamp), so an hour in Chill mode cannot
// quietly turn "satisfying" into one of the viewer's top interests.
import { q } from "./db.js";
import { topicWords, stemWord, prettyTopic } from "./topics.js";

export const VIBES = {
  auto: { id: "auto", label: "For you", emoji: "✦", blurb: "Your feed, exactly as axol has learned it.",
    words: [], vibeWeight: 0, matchMul: 1, exploreMul: 1, wildChance: 0.6 },
  chill: { id: "chill", label: "Chill", emoji: "🌙", blurb: "Calm, satisfying, slow clips.",
    words: ["satisfying", "asmr", "relaxing", "relax", "calm", "cozy", "chill", "lofi", "aesthetic", "nature", "scenery", "ocean", "rain", "garden", "gardening", "animals", "cute", "pets", "cooking", "baking", "art", "painting", "pottery", "coffee", "slow", "ambient", "meditation", "yoga"],
    vibeWeight: 0.9, matchMul: 0.85, exploreMul: 0.7, wildChance: 0.3 },
  learn: { id: "learn", label: "Learn", emoji: "💡", blurb: "Explainers, how-tos and things you didn't know.",
    words: ["tutorial", "explained", "explainer", "howto", "lesson", "guide", "tip", "facts", "fact", "science", "history", "engineering", "math", "physics", "chemistry", "biology", "space", "documentary", "education", "educational", "learn", "learning", "study", "programming", "coding", "language", "psychology", "finance", "hack"],
    vibeWeight: 0.9, matchMul: 0.9, exploreMul: 0.9, wildChance: 0.4 },
  hype: { id: "hype", label: "Hype", emoji: "⚡", blurb: "Big moments, highlights and adrenaline.",
    words: ["highlight", "epic", "insane", "crazy", "hype", "extreme", "stunt", "trick", "dunk", "goal", "knockout", "race", "racing", "drift", "parkour", "bmx", "motocross", "skateboarding", "snowboarding", "surfing", "skydiving", "compilation", "edm", "dance", "drop", "motivation", "motivational", "record"],
    vibeWeight: 0.9, matchMul: 0.85, exploreMul: 0.8, wildChance: 0.4 },
  surprise: { id: "surprise", label: "Surprise me", emoji: "🎲", blurb: "Mostly things you haven't seen before.",
    words: [], vibeWeight: 0, matchMul: 0.45, exploreMul: 2.6, wildChance: 1 },
};
export const VIBE_IDS = Object.keys(VIBES);
export const DEFAULT_VIBE = "auto";

const stems = new Map(VIBE_IDS.map((id) => [id, new Set(VIBES[id].words.map(stemWord))]));

export const isVibe = (id) => Object.prototype.hasOwnProperty.call(VIBES, id);
export const vibeOf = (id) => (isVibe(id) ? VIBES[id] : VIBES[DEFAULT_VIBE]);

/** True when this tag carries one of the mode's words ("asmr-cooking" fits Chill). */
export function tagFitsVibe(tag, id) {
  const set = stems.get(id);
  if (!set || !set.size) return false;
  return topicWords(tag).some((w) => set.has(w));
}

/**
 * How well a clip fits a mode, 0..1: the relevance-weighted share of its tags that carry the
 * mode's words. Also returns the strongest fitting tag, so the Why panel can name it.
 */
export function vibeFit(tags, id) {
  const set = stems.get(id);
  if (!set || !set.size || !tags.length) return { fit: 0, tag: null };
  let sum = 0, rel = 0, best = null;
  for (const t of tags) {
    const r = t.relevance ?? 1;
    rel += r;
    if (tagFitsVibe(t.tag, id)) { sum += r; if (!best || r > (best.relevance ?? 1)) best = t; }
  }
  return { fit: Math.min(1, (sum / Math.max(1, rel)) * 1.6), tag: best ? best.tag : null };
}

/** Plain-language line for the Why panel when a mode helped pick a clip. */
export function vibeReason(id, tag) {
  const v = vibeOf(id);
  return tag ? `Fits ${v.label} mode: ${prettyTopic(tag)}` : `Fits ${v.label} mode`;
}

/**
 * The learner's discount for one tag of a clip that was ranked under a mode. The mode, not the
 * viewer's taste, put that vibe in front of them, so watching it teaches half as much and never
 * adopts it as a brand-new interest. Outside a mode (or for tags the mode says nothing about)
 * learning is unchanged. A "Surprise me" pick was forced exploration, so it counts a bit less.
 */
export function modeDamp(mode, tag) {
  if (!mode || mode === DEFAULT_VIBE || !isVibe(mode)) return 1;
  if (mode === "surprise") return 0.75;
  return tagFitsVibe(tag, mode) ? 0.5 : 1;
}

export function getVibe(userId) {
  const mode = q.get("SELECT vibe_mode FROM profiles WHERE user_id = ?", userId)?.vibe_mode;
  return isVibe(mode) ? mode : DEFAULT_VIBE;
}

export function setVibe(userId, mode) {
  if (!isVibe(mode)) throw new Error("unknown vibe mode");
  q.run("UPDATE profiles SET vibe_mode = ? WHERE user_id = ?", mode, userId);
  return mode;
}

/** The modes as the app shows them. */
export const vibeList = () => VIBE_IDS.map((id) => ({ id, label: VIBES[id].label, emoji: VIBES[id].emoji, blurb: VIBES[id].blurb }));

// Converts raw watch behaviour into an engagement score and nudges interest weights.
import { db, q, now, transaction } from "./db.js";
import { config } from "./config.js";
import { topicKey, relate } from "./topics.js";
import { modeDamp } from "./vibes.js";

const L = config.learning;

/**
 * Engagement score for one impression. Roughly in [-1.5, 2].
 *   0 = neutral (watched ~45%), >0 = liked it, <0 = bounced.
 */
export function engagementScore(imp) {
  const duration = Math.max(imp.duration_ms || 0, 5000);
  const watched = Math.max(0, imp.watched_ms || 0);
  if (imp.hidden) return -1.5;
  // Loops count: watching 1.4x the length is a strong signal.
  const completion = Math.min(1.5, watched / duration);
  let score;
  if (watched < L.quickSkipMs && completion < 0.25) score = -1; // hard skip
  else score = clamp((completion - L.neutralCompletion) * 2, -1, 1.2);
  if (imp.liked) score += 0.6;
  // Saving a clip to watch again is at least as deliberate as a like.
  if (imp.saved) score += 0.7;
  if (imp.shared) score += 0.5;
  if (imp.replays > 0) score += 0.2 * Math.min(3, imp.replays);
  return clamp(score, -1.5, 2);
}

export function completionOf(imp) {
  const duration = Math.max(imp.duration_ms || 0, 5000);
  return Math.min(1.5, Math.max(0, imp.watched_ms || 0) / duration);
}

/**
 * Apply one finalized impression to the user's interest model.
 * Returns the per-tag deltas so the UI can show "the feed just learned ...".
 */
export function learnFromImpression(userId, imp, video) {
  const score = engagementScore(imp);
  const tags = safeTags(video.tags_json);
  const deltas = [];
  transaction(() => {
    // Gentle global decay so stale interests fade and the model stays plastic.
    db.prepare("UPDATE interests SET weight = weight * ? WHERE user_id = ?").run(L.decay, userId);

    const get = db.prepare("SELECT weight, impressions, positive FROM interests WHERE user_id = ? AND tag = ?");
    const upd = db.prepare("UPDATE interests SET weight = ?, impressions = impressions + 1, positive = positive + ?, updated_at = ? WHERE user_id = ? AND tag = ?");
    const ins = db.prepare("INSERT INTO interests (user_id, tag, weight, impressions, positive, origin, updated_at) VALUES (?, ?, ?, 1, ?, 'learned', ?)");

    // The viewer's interests, findable by canonical topic and by subject word.
    const all = db.prepare("SELECT tag, weight FROM interests WHERE user_id = ?").all(userId);
    const byKey = new Map();
    for (const r of all) { const k = topicKey(r.tag); const cur = byKey.get(k); if (!cur || Math.abs(r.weight) > Math.abs(cur.weight)) byKey.set(k, r); }
    // A related interest must share the clip tag's SUBJECT, not just a format word: a coffee POV
    // says nothing about a motocross-POV interest.
    const related = (tag) => {
      let best = null;
      for (const r of all) {
        const rel = relate(r.tag, tag);
        if (!rel || rel.kind !== "related") continue;
        const pull = Math.abs(r.weight) * rel.strength;
        if (!best || pull > best.pull) best = { row: r, strength: rel.strength, pull };
      }
      return best;
    };
    for (const { tag, relevance } of tags) {
      // A tag the viewer's vibe mode went looking for teaches less: the mode, not their taste,
      // put it on screen (vibes.js). Outside a mode this is 1.
      const damp = modeDamp(imp.mode, tag);
      // The same topic under another name ("big-air-motocross") trains the row the viewer already has.
      const own = byKey.get(topicKey(tag));
      const row = own ? get.get(userId, own.tag) : null;
      const positive = score > 0.15 ? 1 : 0;
      if (row) {
        // Soft ceiling: the closer |w| is to maxWeight the smaller the step.
        const room = 1 - Math.min(1, Math.abs(row.weight) / L.maxWeight);
        const delta = L.rate * score * relevance * damp * (0.35 + 0.65 * room);
        const w = clamp(row.weight + delta, -L.maxWeight, L.maxWeight);
        upd.run(w, positive, now(), userId, own.tag);
        own.weight = w;
        deltas.push({ tag: own.tag, delta: w - row.weight, weight: w });
        continue;
      }
      const rel = related(tag);
      if (rel) {
        // No interest in exactly this, but one on the same subject: train it at reduced strength.
        const r = rel.row;
        const room = 1 - Math.min(1, Math.abs(r.weight) / L.maxWeight);
        const delta = L.rate * score * relevance * damp * 0.6 * rel.strength * (0.35 + 0.65 * room);
        const w = clamp(r.weight + delta, -L.maxWeight, L.maxWeight);
        upd.run(w, positive, now(), userId, r.tag);
        r.weight = w;
        deltas.push({ tag: r.tag, delta, weight: w });
      } else if (score > 0.3 && relevance >= 0.5 && damp === 1) {
        // Only adopt brand-new topics when the clip clearly landed.
        const w = L.rate * score * relevance;
        ins.run(userId, tag, w, positive, now());
        all.push({ tag, weight: w }); byKey.set(topicKey(tag), all[all.length - 1]);
        deltas.push({ tag, delta: w, weight: w, isNew: true });
      }
    }

    db.prepare(`INSERT INTO source_affinity (user_id, source, views, score_sum) VALUES (?, ?, 1, ?)
      ON CONFLICT(user_id, source) DO UPDATE SET views = views + 1, score_sum = score_sum + excluded.score_sum`)
      .run(userId, video.source, score);

    db.prepare("UPDATE impressions SET score = ?, finalized = 1, updated_at = ? WHERE id = ?").run(score, now(), imp.id);
    db.prepare("UPDATE profiles SET events_since_synth = events_since_synth + 1 WHERE user_id = ?").run(userId);
  });
  deltas.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return { score, deltas };
}

export function safeTags(json) {
  try {
    const t = JSON.parse(json || "[]");
    return Array.isArray(t) ? t.filter((x) => x && x.tag) : [];
  } catch {
    return [];
  }
}

export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

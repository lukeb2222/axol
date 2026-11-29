// Saved clips: a personal collection the viewer can come back to and play again.
// Saving also teaches the feed: an impression saved while watching scores like a strong like
// (learner.engagementScore), so it trains the same tags a full watch would.
import { db, q, uid, now, transaction } from "./db.js";
import { publicVideo } from "./videoView.js";
import { PLAYABLE } from "./ranker.js";
import { steerableTopics } from "./topics.js";
import { safeTags } from "./learner.js";

export class SaveError extends Error {}

/** Which of these clips the viewer has saved. */
export function savedSet(userId, videoIds) {
  const ids = [...new Set((videoIds || []).map(String))];
  if (!ids.length) return new Set();
  return new Set(q.all(`SELECT video_id FROM saves WHERE user_id = ? AND video_id IN (${ids.map(() => "?").join(",")})`, userId, ...ids).map((r) => r.video_id));
}

/** Save the clip shown in this impression. Idempotent. */
export function saveClip(userId, impressionId) {
  const imp = q.get("SELECT id, video_id FROM impressions WHERE id = ? AND user_id = ?", String(impressionId || ""), userId);
  if (!imp) throw new SaveError("unknown clip");
  transaction(() => {
    q.run("INSERT INTO saves (user_id, video_id, impression_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, video_id) DO NOTHING", userId, imp.video_id, imp.id, now());
    q.run("UPDATE impressions SET saved = 1, updated_at = ? WHERE id = ?", now(), imp.id);
  });
  return { saved: true, videoId: imp.video_id, count: savedCount(userId) };
}

/** Remove a clip from the collection, by the impression it is playing in or by clip id. */
export function unsaveClip(userId, { impressionId, videoId } = {}) {
  let vid = videoId ? String(videoId) : null;
  const imp = impressionId ? q.get("SELECT id, video_id FROM impressions WHERE id = ? AND user_id = ?", String(impressionId), userId) : null;
  if (imp) vid = imp.video_id;
  if (!vid) throw new SaveError("unknown clip");
  transaction(() => {
    q.run("DELETE FROM saves WHERE user_id = ? AND video_id = ?", userId, vid);
    // An unsave before the clip has been scored takes the save back out of what it teaches.
    if (imp) q.run("UPDATE impressions SET saved = 0, updated_at = ? WHERE id = ?", now(), imp.id);
  });
  return { saved: false, videoId: vid, count: savedCount(userId) };
}

export const savedCount = (userId) => q.get("SELECT COUNT(*) AS n FROM saves WHERE user_id = ?", userId)?.n || 0;

/** The collection, newest first, as tiles (no impressions are created just for looking). */
export function listSaved(userId, { limit = 60 } = {}) {
  const rows = q.all(`SELECT v.*, s.created_at AS saved_at FROM saves s JOIN videos v ON v.id = s.video_id
     WHERE s.user_id = ? ORDER BY s.created_at DESC LIMIT ?`, userId, Math.max(1, Math.min(200, limit)));
  return { total: savedCount(userId), items: rows.map((v) => ({ ...publicVideo(v), saved: true, savedAt: v.saved_at, playable: v.tagged !== 2 && (v.source === "youtube" || !!v.media_file) })) };
}

/**
 * Open saved clips in the player: one fresh impression per clip, in the order given, so watching
 * them again is measured like any other view. Clips that can no longer play are left out.
 */
export function playSaved(userId, videoIds) {
  const wanted = [...new Set((videoIds || []).map(String))].slice(0, 60);
  if (!wanted.length) return [];
  const rows = q.all(`SELECT v.*, s.created_at AS saved_at FROM saves s JOIN videos v ON v.id = s.video_id
     WHERE s.user_id = ? AND v.tagged != 2 AND ${PLAYABLE} AND v.id IN (${wanted.map(() => "?").join(",")})`, userId, ...wanted);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const label = "You saved this";
  const ins = db.prepare("INSERT INTO impressions (id, user_id, video_id, served_at, duration_ms, reason, why_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  return transaction(() => wanted.map((id) => byId.get(id)).filter(Boolean).map((v) => {
    const impressionId = uid();
    const when = new Date(v.saved_at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const why = { kind: "saved", label, detail: `You saved this clip on ${when}.`, signals: [{ kind: "saved", label: `Saved on ${when}`, value: null }] };
    ins.run(impressionId, userId, v.id, now(), v.duration_ms, label, JSON.stringify(why), now());
    return { impressionId, reason: label, saved: true, ...publicVideo(v), why: { ...why, topic: null, clipTopics: steerableTopics(safeTags(v.tags_json)).map((t) => t.label) } };
  }));
}

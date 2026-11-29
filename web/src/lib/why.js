// Plain-language helpers for the "Why this clip?" overlay and the vibe switcher. Pure functions.

/** The modes the feed offers, in order (the server's list in server/src/vibes.js is the authority). */
export const VIBES = [
  { id: "auto", label: "For you", emoji: "✦" },
  { id: "chill", label: "Chill", emoji: "🌙" },
  { id: "learn", label: "Learn", emoji: "💡" },
  { id: "hype", label: "Hype", emoji: "⚡" },
  { id: "surprise", label: "Surprise me", emoji: "🎲" },
];
export const vibeById = (id) => VIBES.find((v) => v.id === id) || VIBES[0];

const KIND_ICON = { love: "♥", asked: "✎", guess: "?", explore: "🧭", vibe: "✦", fresh: "✧", platform: "▶", instant: "⚡", wild: "🎲", saved: "🔖" };

/**
 * The top reasons for a clip, ready to show: [{ kind, icon, text, strength }].
 * "strength" is the reason's share of the strongest one (0..1), for a small meter; reasons that
 * carry no number (the wild card, a saved clip) show as full. Falls back to the one-line label
 * for clips served before breakdowns existed.
 */
export function topReasons(why, max = 3) {
  const list = Array.isArray(why?.signals) ? why.signals.filter((s) => s && s.label) : [];
  if (!list.length) return why?.label ? [{ kind: why.kind || "", icon: "✦", text: why.label, strength: 1 }] : [];
  const top = Math.max(0.01, ...list.map((s) => (typeof s.value === "number" ? s.value : 0)));
  return list.slice(0, max).map((s) => ({
    kind: s.kind,
    icon: KIND_ICON[s.kind] || "✦",
    text: typeof s.value === "number" && (s.kind === "love" || s.kind === "asked" || s.kind === "guess") ? `${s.label} (${s.value.toFixed(2)})` : s.label,
    strength: typeof s.value === "number" ? Math.max(0.08, Math.min(1, s.value / top)) : 1,
  }));
}

/** Replace everything after the clip on screen with a re-planned queue (steering, vibe switch). */
export function spliceAfter(items, impressionId, queue) {
  const idx = items.findIndex((i) => i.impressionId === impressionId);
  if (idx < 0 || !Array.isArray(queue)) return items;
  const keep = items.slice(0, idx + 1);
  const seen = new Set(keep.map((i) => i.id));
  return [...keep, ...queue.filter((i) => !seen.has(i.id))];
}

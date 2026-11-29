import React, { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api.js";
import Poster from "./Poster.jsx";
import ReelScroller from "./ReelScroller.jsx";
import { Bookmark, X } from "./Icons.jsx";

const SRC = { youtube: "Shorts", tiktok: "TikTok", instagram: "Reels" };

/**
 * The viewer's saved clips: a grid that plays in axol's own player, newest first.
 * Each tile can be removed from the collection; unsaving inside the player removes it too.
 */
export default function SavedClips({ onPlayerOpen }) {
  const [list, setList] = useState(null); // { total, items }
  const [player, setPlayer] = useState(null); // { items, start }
  const [opening, setOpening] = useState("");
  const [err, setErr] = useState("");

  const load = useCallback(() => api.saved().then(setList).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { onPlayerOpen?.(!!player); return () => onPlayerOpen?.(false); }, [player, onPlayerOpen]);

  const playable = (list?.items || []).filter((v) => v.playable);
  const open = async (v) => {
    setOpening(v.id); setErr("");
    try {
      const d = await api.playSaved(playable.map((p) => p.id));
      const start = Math.max(0, d.items.findIndex((i) => i.id === v.id));
      if (d.items.length) setPlayer({ items: d.items, start });
    } catch (e) { setErr(e.message); } finally { setOpening(""); }
  };
  const unsave = async (v) => {
    setList((l) => ({ total: Math.max(0, l.total - 1), items: l.items.filter((i) => i.id !== v.id) }));
    try { await api.unsave(v.id); } catch (e) { setErr(e.message); load(); }
  };
  // Toggled in the player: the server already recorded it; mirror it here.
  const onSaved = useCallback((item, on) => {
    setList((l) => {
      if (!l) return l;
      const has = l.items.some((i) => i.id === item.id);
      if (on && !has) return { total: l.total + 1, items: [{ ...item, saved: true, playable: true }, ...l.items] };
      if (!on && has) return { total: Math.max(0, l.total - 1), items: l.items.filter((i) => i.id !== item.id) };
      return l;
    });
  }, []);

  if (!list) return null;
  return (
    <div data-testid="saved">
      <div className="cardhead"><h2>Saved</h2><span className="tiny">{list.total ? `${list.total} clip${list.total === 1 ? "" : "s"} · tap to play` : "your collection"}</span></div>
      {list.total === 0 ? (
        <p className="tiny" style={{ margin: 0, display: "flex", gap: 8, alignItems: "center" }}><Bookmark style={{ width: 16, flex: "none" }} />Tap Save on any clip to keep it here. Saving also tells your feed you want more like it.</p>
      ) : (
        <div className="grid small">
          {list.items.map((v) => (
            <div key={v.id} className={`savedtile ${v.playable ? "" : "gone"}`}>
              <button className="tile" type="button" onClick={() => v.playable && open(v)} disabled={!v.playable || !!opening} aria-label={`Play ${v.title || v.creator || "saved clip"}`}>
                <div className="tilebg" />
                <Poster item={v} className="tileimg" />
                <div className="tileshade" />
                <span className={`srcpill ${v.source}`}>{SRC[v.source] || v.source}</span>
                <span className="tiletitle">{v.playable ? v.title || v.creator : "No longer available"}</span>
                {opening === v.id && <span className="loadspin"><span className="spin light" /></span>}
              </button>
              <button className="unsave" type="button" onClick={() => unsave(v)} aria-label="Remove from saved" title="Remove from saved" data-testid="unsave"><X /></button>
            </div>
          ))}
        </div>
      )}
      {err && <div className="error" style={{ marginTop: 8 }}>{err}</div>}
      {player && (
        <ReelScroller overlay items={player.items} startIndex={player.start} onSaved={onSaved}
          onClose={() => setPlayer(null)} title="Saved" />
      )}
    </div>
  );
}

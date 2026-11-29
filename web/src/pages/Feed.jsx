import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api.js";
import ReelScroller from "../components/ReelScroller.jsx";
import { saveFeedSession, loadFeedSession } from "../lib/feedSession.js";
import { spliceAfter } from "../lib/why.js";
import VibeSwitcher from "../components/VibeSwitcher.jsx";

/** The personal feed: an endless ranked stream, fetched a batch ahead of the viewer. */
export default function Feed({ paused, userId }) {
  const restored = useRef(userId ? loadFeedSession(userId) : null);
  const [items, setItems] = useState(() => restored.current?.items || []);
  const [startIndex] = useState(() => restored.current?.index || 0);
  const [active, setActive] = useState(startIndex);
  const [loading, setLoading] = useState(!restored.current);
  const [empty, setEmpty] = useState(false);
  const [discoveryReady, setDiscoveryReady] = useState(true);
  const [links, setLinks] = useState("");
  const [importing, setImporting] = useState(false);
  const [mode, setMode] = useState("auto");
  const [switching, setSwitching] = useState(false);
  const fetching = useRef(false);
  const opened = useRef(!!restored.current); // the first request of a session asks for the opening clip

  const fetchMore = useCallback(async () => {
    if (fetching.current) return;
    fetching.current = true;
    try {
      const d = await api.feed(8, !opened.current);
      opened.current = true;
      if (typeof d.discoveryReady === "boolean") setDiscoveryReady(d.discoveryReady);
      if (d.mode) setMode(d.mode);
      setItems((prev) => {
        const seen = new Set(prev.map((i) => i.impressionId));
        const seenVideos = new Set(prev.map((i) => i.id));
        const next = d.items.filter((i) => !seen.has(i.impressionId) && !seenVideos.has(i.id));
        setEmpty(!next.length && !prev.length);
        return [...prev, ...next];
      });
    } catch (e) {
      console.warn(e);
    } finally {
      fetching.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => { if (!items.length) fetchMore(); else if (items.length < 6) fetchMore(); }, [fetchMore]);
  // A resumed feed does not fetch right away, so ask which vibe mode is on.
  useEffect(() => { api.mode().then((d) => d?.mode && setMode(d.mode)).catch(() => {}); }, []);
  useEffect(() => { if (userId && items.length) saveFeedSession(userId, { items, index: active }); }, [userId, items, active]);

  // While discovery is still filling an empty catalog, keep checking quietly.
  useEffect(() => {
    if (!empty || !discoveryReady) return;
    const t = setTimeout(fetchMore, 6000);
    return () => clearTimeout(t);
  }, [empty, discoveryReady, fetchMore, items.length]);

  const onRemove = useCallback((impressionId) => setItems((prev) => prev.filter((i) => i.impressionId !== impressionId)), []);

  // Steering re-plans only what comes after the clip it was tapped on. Everything up to and
  // including that clip is kept exactly as it is, so the video on screen is never interrupted.
  const onSteer = useCallback(async (payload) => {
    const res = await api.steer(payload);
    if (Array.isArray(res.queue)) {
      setItems((prev) => {
        const idx = prev.findIndex((i) => i.impressionId === payload.impressionId);
        return idx < 0 ? prev : [...prev.slice(0, idx + 1), ...res.queue];
      });
    }
    return res;
  }, []);

  // A vibe switch works like steering: the clip on screen keeps playing and everything loaded
  // after it is replaced by clips ranked for the new mode. The taste profile is not touched.
  const live = useRef({ items, active });
  live.current = { items, active };
  const onVibe = useCallback(async (next) => {
    const prevMode = mode;
    setMode(next); setSwitching(true);
    try {
      const { items: list, active: idx } = live.current;
      const cur = list[idx];
      const res = await api.setMode({ mode: next, queue: cur ? list.slice(idx + 1).map((i) => i.impressionId) : [] });
      if (cur) setItems((prev) => spliceAfter(prev, cur.impressionId, res.queue));
      else setItems(res.queue || []);
    } catch (e) {
      console.warn(e); setMode(prevMode);
    } finally { setSwitching(false); }
  }, [mode]);

  // Keep the saved mark on cached clips in step, so a resumed feed shows it correctly.
  const onSaved = useCallback((item, on) => setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, saved: on } : i))), []);
  const retry = () => { setEmpty(false); setLoading(true); fetchMore(); };
  const doImport = async () => {
    setImporting(true);
    try { await api.importLinks({ text: links }); setLinks(""); retry(); } catch (e) { console.warn(e); } finally { setImporting(false); }
  };

  const tail = (
    <div className="loading-slide">
      {empty ? (
        <div style={{ display: "grid", gap: 12, maxWidth: 360, justifyItems: "center" }}>
          <div className="orb" />
          <h2>{discoveryReady ? "Building your feed" : "Discovery is warming up"}</h2>
          <p className="muted">
            {discoveryReady
              ? "Searching three platforms for clips that fit you. This takes a few seconds the first time."
              : "Video discovery isn't connected on this server yet. You can still add clips by pasting links."}
          </p>
          {discoveryReady ? (
            <button className="btn sm ghost" onClick={retry}>Refresh</button>
          ) : (
            <>
              <textarea style={{ minHeight: 70 }} value={links} onChange={(e) => setLinks(e.target.value)} placeholder="Paste a few video links…" />
              <div className="row" style={{ justifyContent: "center" }}>
                <button className="btn sm primary" onClick={doImport} disabled={!links.trim() || importing}>{importing && <span className="spin" />}Add clips</button>
                <button className="btn sm ghost" onClick={retry}>Try again</button>
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="skeleton"><div className="shimmer" /><p className="muted">{loading ? "Lining up your next clips…" : "Finding more for you…"}</p></div>
      )}
    </div>
  );

  return <ReelScroller items={items} onNeedMore={fetchMore} onRemove={onRemove} onSteer={onSteer} paused={paused} tail={tail} startIndex={startIndex} onActiveChange={setActive}
    onSaved={onSaved} right={<VibeSwitcher mode={mode} onChange={onVibe} busy={switching} />} />;
}

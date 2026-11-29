import React, { useEffect, useRef, useState } from "react";
import { VIBES, vibeById } from "../lib/why.js";

/**
 * The feed's vibe switcher: a pill in the player's top bar that opens a short menu of modes.
 * A mode re-weights what comes next for this viewer; it never rewrites their taste profile.
 */
export default function VibeSwitcher({ mode, onChange, busy }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const cur = vibeById(mode);
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", esc, true);
    return () => { window.removeEventListener("pointerdown", close, true); window.removeEventListener("keydown", esc, true); };
  }, [open]);
  const pick = (id) => { setOpen(false); if (id !== cur.id) onChange?.(id); };
  return (
    <div className="vibes" ref={ref}>
      <button className={`pill vibepill ${cur.id !== "auto" ? "hot" : ""}`} onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} data-testid="vibe-pill" data-mode={cur.id} title="Change the vibe of your next clips">
        {busy ? <span className="spin light" /> : <span aria-hidden="true">{cur.emoji}</span>}{cur.label}
      </button>
      {open && (
        <div className="vibemenu" role="menu" aria-label="Vibe">
          <div className="why-head">Vibe for your next clips</div>
          {VIBES.map((v) => (
            <button key={v.id} role="menuitemradio" aria-checked={v.id === cur.id} className={`vibeopt ${v.id === cur.id ? "on" : ""}`} onClick={() => pick(v.id)} data-testid={`vibe-${v.id}`}>
              <span className="vibe-emoji" aria-hidden="true">{v.emoji}</span>{v.label}
            </button>
          ))}
          <p className="tiny" style={{ margin: "4px 2px 0" }}>Changes what comes next, not what axol has learned about you.</p>
        </div>
      )}
    </div>
  );
}

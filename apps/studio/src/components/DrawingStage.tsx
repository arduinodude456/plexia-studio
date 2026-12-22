import { useEffect, useRef, useState } from "react";
import { getDrawingState, paintStrokes, startDrawing, stopDrawing, type DrawingState } from "@plexia/shared";
import "./Kahoot.css";

export function DrawingBoard({ state }: { state: DrawingState }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => { if (ref.current) paintStrokes(ref.current, state.strokes); }, [state.strokes]);
  return <canvas ref={ref} width={1000} height={750} className="px-board" aria-label="Live-Zeichnung" />;
}

export function DrawingStage({ sessionId, slideId, prompt, running }: { sessionId: string; slideId: string; prompt: string; running: boolean }) {
  const [state, setState] = useState<DrawingState | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true, timer = 0;
    const poll = async () => {
      try { const next = await getDrawingState(sessionId, slideId); if (live) { setState(next); setError(""); } }
      catch (e) { if (live) setError((e as Error).message); }
      if (live) timer = window.setTimeout(poll, 600);
    };
    void poll();
    return () => { live = false; window.clearTimeout(timer); };
  }, [sessionId, slideId]);
  const act = async (action: typeof startDrawing) => {
    setBusy(true);
    try { await action(sessionId, slideId); setError(""); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  if (!state) return <div className="px-draw px-draw-idle">
    <h2>✏️ Zeichnen &amp; Raten</h2>
    <p>Eine Person wird ausgelost und hat 60 Sekunden.</p>
    <button type="button" className="px-btn" disabled={busy || !running} onClick={() => void act(startDrawing)}>🎲 Zeichner auslosen</button>
    {error && <p role="alert">{error}</p>}
  </div>;
  const seconds = Math.ceil(state.remainingMs / 1000);
  return <div className="px-draw">
    <header>
      <strong key={state.drawerName} className="px-pop">{state.done ? "Auflösung" : `✏️ ${state.drawerName} zeichnet`}</strong>
      <span>{state.done ? <b className="px-pop px-term">{state.term?.split(",")[0]}</b> : prompt}</span>
      {!state.done && <b className={`px-clock${seconds <= 10 ? " urgent" : ""}`}>{seconds}</b>}
    </header>
    <div className="px-draw-body">
      <DrawingBoard state={state} />
      <aside aria-live="polite">
        <h3>✓ {state.winners.length} richtig</h3>
        {state.done
          ? state.winners.map((w) => <p className="px-chip good" key={w.nickname}>{w.nickname} <b>+{w.points}</b></p>)
          : state.wrong.slice().reverse().map((w) => <p className="px-chip" key={w.id}>{w.guess} <small>{w.nickname}</small></p>)}
      </aside>
    </div>
    <footer>
      {!state.done && <button type="button" className="px-btn small" disabled={busy} onClick={() => void act(stopDrawing)}>Jetzt auflösen</button>}
      <button type="button" className="px-btn small ghost" disabled={busy || !running} onClick={() => { if (window.confirm("Neu auslosen? Die Tipps und Punkte dieser Runde werden gelöscht.")) void act(startDrawing); }}>Neu auslosen</button>
      {error && <span role="alert">{error}</span>}
    </footer>
  </div>;
}

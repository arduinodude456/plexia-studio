import { useEffect, useRef, useState, type CSSProperties } from "react";
import { getDrawingState, getSessionRanking, requireSupabase, type DrawingState, type RankingEntry } from "@plexia/shared";
import { DrawingBoard } from "./DrawingStage";
import "./Kahoot.css";

interface Option { label: string; count: number; correct?: boolean }
interface Props {
  sessionId: string; presentationId: string; slideId: string; drawing: boolean; quizKind: string; question: string;
  options: Option[]; answered: number; previous: Map<string, { points: number; place: number }>;
  nextLabel: string; onNext: () => void; onClose: () => void;
}

function CountUp({ from, to }: { from: number; to: number }) {
  const [value, setValue] = useState(from);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { setValue(to); return; }
    let frame = 0; const start = performance.now();
    const step = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - start - 500) / 1100));
      setValue(Math.round(from + (to - from) * t));
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [from, to]);
  return <>{value.toLocaleString("de-DE")}</>;
}

export function KahootReveal({ sessionId, presentationId, slideId, drawing, quizKind, question, options, answered, previous, nextLabel, onNext, onClose }: Props) {
  const [phase, setPhase] = useState<"results" | "ranking">("results");
  const [rows, setRows] = useState<RankingEntry[] | null>(null);
  const [draw, setDraw] = useState<DrawingState | null>(null);
  const [solution, setSolution] = useState("");
  const [error, setError] = useState("");
  const before = useRef(new Map(previous));
  const special = ["type", "slider", "puzzle", "pin"].includes(quizKind);

  useEffect(() => {
    if (drawing) void getDrawingState(sessionId, slideId).then(setDraw).catch((e: Error) => setError(e.message));
    else if (special) void requireSupabase().from("teacher_quiz_extra_keys").select("key").eq("presentation_id", presentationId).eq("slide_id", slideId).maybeSingle()
      .then(({ data }) => {
        const k = data?.key;
        if (k) setSolution(k.kind === "type" ? k.accepted.join(" / ") : k.kind === "puzzle" ? k.order.join(" → ") : k.kind === "slider" ? String(k.value) : "Siehe markierte Stelle im Bild");
      });
  }, []);

  const showRanking = async () => {
    setPhase("ranking"); setError("");
    try {
      const next = await getSessionRanking(sessionId);
      setRows(next);
      previous.clear();
      next.forEach((r, place) => previous.set(r.nickname, { points: r.points, place }));
    } catch { setError("Rangliste zurzeit nicht verfügbar."); }
  };

  const max = Math.max(1, ...options.map((o) => o.count));
  return <div className="px-reveal" role="dialog" aria-label="Ergebnisse">
    <button type="button" className="px-close" onClick={onClose} aria-label="Schließen">✕</button>
    {phase === "results" ? <>
      <h2 className="px-pop">{drawing ? "Das war gesucht" : question}</h2>
      {drawing ? <>
        <p className="px-term px-pop">{draw?.term?.split(",")[0] ?? "…"}</p>
        {draw && <DrawingBoard state={draw} />}
        <div className="px-winners">{draw?.winners.map((w, i) => <span className="px-chip good" style={{ animationDelay: `${i * 120}ms` }} key={w.nickname}>{w.nickname} <b>+{w.points}</b></span>)}
          {draw && !draw.winners.length && <span>Diesmal hat es niemand erraten.</span>}</div>
      </> : special ? <>
        <p className="px-term px-pop">{solution || "…"}</p><p>{answered} Antworten</p>
      </> : <div className="px-bars">{options.map((o, i) => <div key={i} className={`px-bar${o.correct ? " right" : ""}`}>
        <b>{o.count}</b>
        <i style={{ "--h": o.count / max } as CSSProperties} />
        <span><em aria-hidden="true">{["▲", "◆", "●", "■"][i % 4]}</em> {o.label}{o.correct ? " ✓" : ""}</span>
      </div>)}</div>}
      <button type="button" className="px-btn" onClick={() => void showRanking()}>Rangliste →</button>
    </> : <>
      <h2 className="px-pop">🏆 Rangliste</h2>
      <ol className="px-rank">{rows?.slice(0, 5).map((r, place) => {
        const old = before.current.get(r.nickname);
        const from = old?.points ?? 0;
        const moved = old ? old.place - place : 0;
        return <li key={r.nickname} className={place === 0 ? "first" : ""} style={{ "--from": old ? Math.max(-4, Math.min(4, old.place - place)) : 4, animationDelay: `${place * 90}ms` } as CSSProperties}>
          <span>{place + 1}</span>
          <strong>{r.nickname}{r.streak > 1 && <small> 🔥{r.streak}</small>}</strong>
          {moved > 0 && <em>▲{moved}</em>}
          {r.points > from && <small>+{(r.points - from).toLocaleString("de-DE")}</small>}
          <b><CountUp from={from} to={r.points} /></b>
        </li>;
      })}</ol>
      {!rows && !error && <p>Wird geladen …</p>}
      <button type="button" className="px-btn" onClick={onNext}>{nextLabel}</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

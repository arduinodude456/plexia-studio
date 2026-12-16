import { useEffect, useState } from "react";
import { requireSupabase } from "@plexia/shared";

type Content = Record<string, unknown>;
const kinds = [["", "Multiple Choice"], ["truefalse", "Richtig/Falsch"], ["type", "Tippantwort"], ["slider", "Schieberegler"], ["puzzle", "Puzzle (Reihenfolge)"], ["pin", "Pin setzen"]];
const hints: Record<string, string> = { type: "Gültige Antworten, eine pro Zeile", slider: "Richtiger Wert, Toleranz (z. B. 50, 5)", puzzle: "Teile in richtiger Reihenfolge, eins pro Zeile", pin: "Zielpunkt in Prozent: x, y, Radius (z. B. 40, 60, 8)" };

function shuffle(items: string[]) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i -= 1) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a.length > 1 && a.every((x, i) => x === items[i]) ? [...a.slice(1), a[0]] : a;
}

export function QuizKindPanel({ presentationId, slideId, content, onPatch }: { presentationId: string; slideId: string; content: Content; onPatch: (patch: Content) => void }) {
  const kind = String(content.quizKind ?? "");
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  const table = () => requireSupabase().from("teacher_quiz_extra_keys");
  useEffect(() => {
    setText(""); setStatus("");
    if (!hints[kind]) return;
    let live = true;
    void table().select("key").eq("presentation_id", presentationId).eq("slide_id", slideId).maybeSingle().then(({ data }) => {
      const k = data?.key;
      if (!live || !k || k.kind !== kind) return;
      setText(kind === "type" ? k.accepted.join("\n") : kind === "puzzle" ? k.order.join("\n") : kind === "slider" ? `${k.value}, ${k.tolerance}` : `${k.x}, ${k.y}, ${k.radius}`);
    });
    return () => { live = false; };
  }, [presentationId, slideId, kind]);

  async function choose(next: string) {
    if (!hints[next]) await table().delete().eq("presentation_id", presentationId).eq("slide_id", slideId);
    onPatch({ quizKind: next || undefined, ...(next === "truefalse" ? { options: ["Richtig", "Falsch"], allowMultiple: false } : {}) });
  }
  async function save() {
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const n = text.split(",").map((x) => Number(x.trim()));
    const need = kind === "slider" ? 2 : 3;
    if (!lines.length || ((kind === "slider" || kind === "pin") && (n.length !== need || n.some(Number.isNaN)))) return setStatus("Bitte Eingabe prüfen.");
    const key = kind === "type" ? { kind, accepted: lines } : kind === "puzzle" ? { kind, order: lines } : kind === "slider" ? { kind, value: n[0], tolerance: n[1] } : { kind, x: n[0], y: n[1], radius: n[2] };
    const { error } = await table().upsert({ presentation_id: presentationId, slide_id: slideId, key });
    if (!error && kind === "puzzle") onPatch({ options: shuffle(lines) });
    setStatus(error ? `Nicht gespeichert: ${error.message}` : "Lösung gespeichert.");
  }
  return <div>
    <label>Fragetyp<select value={kind} onChange={(e) => void choose(e.target.value)}>{kinds.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
    {kind === "slider" && <>{["min", "max"].map((f) => <label key={f}>{f === "min" ? "Minimum" : "Maximum"}<input type="number" value={Number(content[f] ?? (f === "min" ? 0 : 100))} onChange={(e) => onPatch({ [f]: Number(e.target.value) })} /></label>)}</>}
    {kind === "pin" && <label>Bild-Adresse (https)<input value={String(content.pinImage ?? "")} onChange={(e) => onPatch({ pinImage: e.target.value })} /></label>}
    {hints[kind] && <><label>{hints[kind]}<textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} /></label><button type="button" className="button secondary" onClick={() => void save()}>Lösung speichern</button><small role="status">{status}</small></>}
  </div>;
}

import { useEffect, useState } from "react";
import { requireSupabase } from "@plexia/shared";

type Content = Record<string, unknown>;
const kinds = [["", "Auswahl", "Antworten antippen"], ["truefalse", "Richtig/Falsch", "Zwei Knöpfe"], ["type", "Tippen", "Antwort schreiben"], ["slider", "Regler", "Zahl schätzen"], ["puzzle", "Puzzle", "Reihenfolge ordnen"], ["pin", "Pin", "Stelle im Bild"]];
const hints: Record<string, string> = { type: "Welche Antworten zählen? Eine pro Zeile.", slider: "Richtige Zahl und erlaubte Abweichung, mit Komma: 50, 5", puzzle: "Schreib die Teile in der richtigen Reihenfolge, eins pro Zeile.", pin: "Tippe unten im Bild auf die richtige Stelle." };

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
    onPatch({ quizKind: next || undefined, ...(next === "truefalse" ? { options: ["Richtig", "Falsch"], allowMultiple: false } : kind === "truefalse" || kind === "puzzle" ? { options: ["Antwort A", "Antwort B", "Antwort C"] } : {}) });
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
  const [x, y, radius = 8] = text.split(",").map(Number);
  return <div className="kind-panel">
    <strong>Fragetyp</strong>
    <div className="kind-grid">{kinds.map(([v, l, d]) => <button type="button" key={v} aria-pressed={kind === v} onClick={() => { if (v !== kind) void choose(v); }}><b>{l}</b><small>{d}</small></button>)}</div>
    {kind === "slider" && <div className="kind-row">{["min", "max"].map((f) => <label key={f}>{f === "min" ? "Von" : "Bis"}<input type="number" value={Number(content[f] ?? (f === "min" ? 0 : 100))} onChange={(e) => onPatch({ [f]: Number(e.target.value) })} /></label>)}</div>}
    {kind === "pin" && <label>Bild-Adresse (https)<input type="url" placeholder="https://…" value={String(content.pinImage ?? "")} onChange={(e) => onPatch({ pinImage: e.target.value })} /></label>}
    {hints[kind] && <>
      <p>{hints[kind]}</p>
      {kind === "pin" ? Boolean(content.pinImage) && <div className="kind-pin"><img src={String(content.pinImage)} alt="Richtige Stelle antippen" onClick={(e) => { const b = e.currentTarget.getBoundingClientRect(); setText(`${Math.round((e.clientX - b.left) / b.width * 100)}, ${Math.round((e.clientY - b.top) / b.height * 100)}, 8`); setStatus("Noch nicht gespeichert."); }} />{text && <i style={{ left: `${x}%`, top: `${y}%`, width: `${radius * 2}%` }} />}</div>
        : <textarea aria-label="Lösung" rows={kind === "slider" ? 1 : 4} value={text} onChange={(e) => { setText(e.target.value); setStatus("Noch nicht gespeichert."); }} />}
      <button type="button" className="kind-save" onClick={() => void save()}>Lösung speichern</button>
      <small role="status">{status}</small>
    </>}
    {(kind === "" || kind === "truefalse") && <p>Markiere darunter die richtige Antwort.</p>}
  </div>;
}

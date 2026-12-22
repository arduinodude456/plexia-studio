import { useEffect, useState } from "react";
import { hasSupabaseConfig, requireSupabase } from "@plexia/shared";

export function DrawingTermPanel({ presentationId, slideId }: { presentationId: string; slideId: string }) {
  const [term, setTerm] = useState("");
  const [status, setStatus] = useState("");
  const table = () => requireSupabase().from("teacher_drawing_terms");
  useEffect(() => {
    setTerm(""); setStatus("");
    if (!hasSupabaseConfig) return;
    let live = true;
    void table().select("term").eq("presentation_id", presentationId).eq("slide_id", slideId).maybeSingle()
      .then(({ data }) => { if (live && data) setTerm(String(data.term)); });
    return () => { live = false; };
  }, [presentationId, slideId]);
  async function save() {
    if (!hasSupabaseConfig) return setStatus("Zeichnen braucht die Cloud-Verbindung.");
    if (!term.trim()) return setStatus("Bitte einen Begriff eingeben.");
    const { error } = await table().upsert({ presentation_id: presentationId, slide_id: slideId, term: term.trim() });
    setStatus(error ? `Nicht gespeichert: ${error.message}` : "Begriff gespeichert.");
  }
  return <div className="kind-panel">
    <label className="prop-label">Geheimer Begriff<input value={term} maxLength={200} placeholder="z. B. Fahrrad, Rad" onChange={(e) => { setTerm(e.target.value); setStatus("Noch nicht gespeichert."); }} /></label>
    <small className="editor-hint">Nur die ausgeloste Person sieht ihn. Weitere gültige Schreibweisen mit Komma trennen.</small>
    <button type="button" className="button secondary full" onClick={() => void save()}>Begriff speichern</button>
    {status && <small role="status">{status}</small>}
  </div>;
}

import { useEffect, useState } from "react";

/** Selbst erzeugte Quizmusik (WebAudio), läuft nur während einer Aktivität. */
export function QuizMusic({ playing }: { playing: boolean }) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!on || !playing) return;
    const ctx = new AudioContext();
    const notes = [262, 330, 392, 330, 294, 370, 440, 370];
    let i = 0;
    const timer = window.setInterval(() => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "triangle"; o.frequency.value = notes[i++ % notes.length];
      g.gain.setValueAtTime(0.08, ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.26);
    }, 280);
    return () => { window.clearInterval(timer); void ctx.close(); };
  }, [on, playing]);
  return <button type="button" className="button secondary" aria-pressed={on} onClick={() => setOn(!on)}>{on ? "🔊 Musik an" : "🔇 Musik aus"}</button>;
}

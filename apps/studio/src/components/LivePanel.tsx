import { QuizMusic } from "./QuizMusic";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Check,
  CirclePause,
  CirclePlay,
  Copy,
  ExternalLink,
  Image as ImageIcon,
  LoaderCircle,
  Maximize2,
  QrCode,
  Radio,
  ScanText,
  Sparkles,
  Square,
  Users,
  X,
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import {
  createClassSession,
  createSnapshotScheduler,
  getClassSession,
  getServerClock,
  estimateServerTime,
  listSessionParticipants,
  createSignedStudentPhotoUrl,
  groqProxy,
  hasSupabaseConfig,
  listGroupAssignments,
  listSessionResponses,
  requestAiEvaluation,
  saveGroupAssignments,
  subscribeToSession,
  supabase,
  updateClassSession,
  updateTeacherReview,
  type ClassSession,
  type Presentation,
  type ServerClockSample,
  type StudentResponse,
  type SyncedClassSession,
} from "@plexia/shared";
import { SlideStage } from "./SlideStage";
import { LiveSlideOverlay, type RankingEntry } from "./LiveSlideOverlay";
import "./LivePanel.css";
import { DrawingStage } from "./DrawingStage";
import { KahootReveal } from "./KahootReveal";

interface Props {
  presentation: Presentation;
  onClose: () => void;
  onPrepareStart: () => Promise<Presentation>;
  saveError?: string;
  onShareResults: (slideId: string, results: SharedSlideResult[]) => Promise<void>;
}

interface ResponseSummary {
  summary: string;
  themes: string[];
  openQuestions: string[];
}

interface HandwritingReading {
  text: string;
  unclearParts: string[];
  confidence?: number;
}

interface PrivateQuizKey { slideId: string; correctIndices: number[]; explanation: string }
interface LiveParticipant { userId: string; nickname: string; joinedAt: string }
export interface SharedSlideResult { slideId: string; title: string; responseCount: number; options?: Array<{ label: string; count: number }> }

const MAX_VISIBLE_RESPONSES = 80;
const publicConnectUrl = (import.meta as ImportMeta & { env: Record<string, string | undefined> }).env.VITE_CONNECT_URL;

function safeText(value: unknown, maxLength = 4000): string {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

export function stripPrivateAnswerFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPrivateAnswerFields);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !["correctIndex", "correct_index", "correctIndices", "correct_indices", "answerKey", "answer_key", "explanation"].includes(key))
    .map(([key, child]) => [key, stripPrivateAnswerFields(child)]));
}

function safeTextList(value: unknown, maxItems = 30): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, maxItems)
    .map((item) => safeText(item, 500).trim())
    .filter(Boolean);
}

function responseText(response: StudentResponse): string {
  if (response.answerText) return response.answerText;
  try {
    return JSON.stringify(response.answerJson) || "Antwort übermittelt";
  } catch {
    return "Antwort übermittelt";
  }
}

function choiceIndicesFor(response: StudentResponse, options: string[]): number[] | null {
  const indices = response.answerJson?.choiceIndices;
  if (Array.isArray(indices)) {
    if (indices.some((value) => typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= options.length)) return null;
    return new Set(indices).size === indices.length ? indices : null;
  }
  const jsonChoices = response.answerJson?.choices;
  const choices: unknown[] = Array.isArray(jsonChoices) ? jsonChoices : response.answerText.split(",").map((value) => value.trim()).filter(Boolean);
  const result: number[] = [];
  for (const value of choices) {
    if (typeof value !== "string") return null;
    const index = options.indexOf(value);
    // Text-based answers are valid only if the label identifies exactly one option.
    if (index < 0 || options.lastIndexOf(value) !== index || result.includes(index)) return null;
    result.push(index);
  }
  return result;
}

function ideasFor(response: StudentResponse): string[] {
  const ideas = response.answerJson?.ideas;
  const source = Array.isArray(ideas) ? ideas : response.answerText.split(/[\n,]+/);
  return source.filter((value): value is string => typeof value === "string").map((value) => value.trim().slice(0, 180)).filter(Boolean);
}

function normalizeWord(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("de-DE").trim().replace(/\s+/gu, " ");
}

function wordFrequencies(responses: StudentResponse[], filter: unknown): Array<{ word: string; count: number }> {
  const config = filter && typeof filter === "object" ? filter as Record<string, unknown> : {};
  const mode = config.mode === "blacklist" || config.mode === "whitelist" ? config.mode : "off";
  const match = config.match === "contains" ? "contains" : "exact";
  const terms = Array.isArray(config.terms)
    ? config.terms.filter((term): term is string => typeof term === "string").map(normalizeWord).filter(Boolean)
    : [];
  const counts = new Map<string, number>();
  for (const response of responses) {
    // A contribution is an entire term or phrase, not separate tokens. Legacy
    // text joins separate ideas with newlines; commas remain part of a phrase.
    const ideas = Array.isArray(response.answerJson?.ideas) ? response.answerJson.ideas : response.answerText.split("\n");
    for (const idea of ideas) {
      if (typeof idea !== "string") continue;
      const phrase = normalizeWord(idea);
      if (!phrase) continue;
      const matches = terms.some((term) => match === "contains" ? phrase.includes(term) : phrase === term);
      if (mode === "blacklist" && matches || mode === "whitelist" && !matches) continue;
      const displayed = phrase.slice(0, 180);
      counts.set(displayed, (counts.get(displayed) ?? 0) + 1);
    }
  }
  return [...counts].map(([word, count]) => ({ word, count })).sort((a, b) => b.count - a.count || a.word.localeCompare(b.word, "de")).slice(0, 40);
}

function exactlyMatchesQuizKey(response: StudentResponse, options: string[], key: PrivateQuizKey): boolean {
  const chosen = choiceIndicesFor(response, options);
  return Boolean(chosen && chosen.length > 0 && chosen.length === key.correctIndices.length && key.correctIndices.every((index) => chosen.includes(index)));
}

function stableHash(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return hash >>> 0;
}

function buildGroupAssignment(sessionId: string, slideId: string, participants: LiveParticipant[], groupSize: number): Record<string, number> {
  const numberOfGroups = Math.max(1, Math.ceil(participants.length / groupSize));
  const shuffled = [...participants].sort((a, b) => stableHash(`${sessionId}:${slideId}:${a.userId}`) - stableHash(`${sessionId}:${slideId}:${b.userId}`));
  return Object.fromEntries(shuffled.map((participant, index) => [participant.userId, (index % numberOfGroups) + 1]));
}

export function LivePanel({ presentation, onClose, onPrepareStart, onShareResults, saveError }: Props) {
  const [session, setSession] = useState<SyncedClassSession | null>(null);
  const storageKey = `plexia.studio.live.${presentation.id}`;
  const [restoring, setRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState("");
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [realtimeStatus, setRealtimeStatus] = useState("CONNECTING");
  const [responses, setResponses] = useState<StudentResponse[]>([]);
  const [dataSyncError, setDataSyncError] = useState("");
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const startLock = useRef(false);
  const [, setClockTick] = useState(0);
  const [clock, setClock] = useState<{ key: string; sample: ServerClockSample } | null>(null);
  const [updatingSession, setUpdatingSession] = useState(false);
  const sessionUpdateLock = useRef(false);
  const requestSnapshot = useRef<(invalidate?: boolean) => void>(() => {});
  const [isOnline, setIsOnline] = useState(() => navigator.onLine);
  const [ending, setEnding] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const liveRootRef = useRef<HTMLDivElement>(null);
  const presentationModeRef = useRef(false);
  const enteredNativeFullscreen = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState("");
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [reviewBusy, setReviewBusy] = useState(false);
  const reviewLock = useRef(false);
  const [evaluating, setEvaluating] = useState("");
  const [score, setScore] = useState("");
  const [feedback, setFeedback] = useState("");
  const [evaluation, setEvaluation] = useState<{
    score: number;
    maxPoints: number;
    feedback: string;
    criteria: Array<{ name: string; points: number; rationale: string }>;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [connectBase, setConnectBase] = useState(
    () => localStorage.getItem("plexia.connect-url") || publicConnectUrl || (location.hostname === "localhost" ? "http://localhost:3001/" : `${location.origin}/`),
  );

  const [summarizing, setSummarizing] = useState(false);
  const [summaryError, setSummaryError] = useState("");
  const [summary, setSummary] = useState<ResponseSummary | null>(null);
  const [signingPhoto, setSigningPhoto] = useState("");
  const [signedPhoto, setSignedPhoto] = useState<{ responseId: string; url: string } | null>(null);
  const [photoError, setPhotoError] = useState("");
  const [readingHandwriting, setReadingHandwriting] = useState("");
  const [handwritingError, setHandwritingError] = useState("");
  const [handwriting, setHandwriting] = useState<{ responseId: string; result: HandwritingReading } | null>(null);
  const [privateQuizKeys, setPrivateQuizKeys] = useState<PrivateQuizKey[]>([]);
  const [quizKeyNotice, setQuizKeyNotice] = useState("");
  const [participants, setParticipants] = useState<LiveParticipant[]>([]);
  const [groupSize, setGroupSize] = useState(4);
  const [groupAssignments, setGroupAssignments] = useState<Record<string, Record<string, number>>>({});
  const [groupsForSlide, setGroupsForSlide] = useState("");
  const [sharingResults, setSharingResults] = useState(false);
  const sharingResultsLock = useRef(false);
  const [shareNotice, setShareNotice] = useState("");
  const [ranking, setRanking] = useState<{ sessionId: string; slideId: string; rows: RankingEntry[]; loading: boolean; error: boolean } | null>(null);

  const [reveal, setReveal] = useState<string | null>(null);
  const revealed = useRef(new Set<string>());
  const pausedByReveal = useRef(false);
  const previousRanking = useRef(new Map<string, { points: number; place: number }>());

  useEffect(() => {
    let active = true;
    let savedId = "";
    try { savedId = sessionStorage.getItem(storageKey) || ""; } catch { /* no storage */ }
    if (!savedId || !hasSupabaseConfig) { setRestoring(false); return; }
    setRestoring(true);
    setRestoreError("");
    void getClassSession(savedId).then((restored) => {
      if (!active) return;
      if (restored.presentationId !== presentation.id) throw new Error("Die gespeicherte Sitzung gehört zu einer anderen Präsentation.");
      setSession(restored);
      setNotice(restored.status === "ended" ? "Die gespeicherte Sitzung ist beendet." : "Die bestehende Sitzung wurde wiederhergestellt.");
    }).catch((e: unknown) => {
      if (active) setRestoreError(e instanceof Error ? e.message : "Die gespeicherte Sitzung konnte nicht wiederhergestellt werden.");
    }).finally(() => { if (active) setRestoring(false); });
    return () => { active = false; };
  }, [storageKey, presentation.id, restoreAttempt]);

  function forgetSavedSession() {
    if (sharingResultsLock.current) return;
    try { sessionStorage.removeItem(storageKey); } catch { /* no storage */ }
    setRestoreError("");
    setSession(null);
    setParticipants([]);
    setResponses([]);
    setGroupAssignments({});
    setLastSyncedAt(null);
    setDataSyncError("");
  }

  const update = (response: StudentResponse) =>
    setResponses((prev) => (prev.some((item) => item.id === response.id)
      ? prev.map((item) => (item.id === response.id ? response : item))
      : [...prev, response]));

  useEffect(() => {
    if (!session || !hasSupabaseConfig) return;
    let active = true;
    const sessionId = session.id;
    const scheduler = createSnapshotScheduler(async (isCurrent) => {
      const [sessionResult, participantsResult, responsesResult, assignmentsResult] = await Promise.allSettled([
        getClassSession(sessionId), listSessionParticipants(sessionId), listSessionResponses(sessionId), listGroupAssignments(sessionId),
      ]);
      if (!isCurrent()) return;
      const errors: string[] = [];
      if (sessionResult.status === "fulfilled") {
        // Never install a read which overlapped a local command.
        if (!sessionUpdateLock.current) setSession(sessionResult.value);
      } else errors.push("Sitzungsstatus");
      if (participantsResult.status === "fulfilled") {
        setParticipants([...new Map(participantsResult.value.map((item) => [item.userId, item])).values()]);
      } else errors.push("Teilnehmendenliste");
      if (responsesResult.status === "fulfilled") {
        setResponses([...new Map(responsesResult.value.map((item) => [item.id, item])).values()]);
      } else errors.push("Antworten");
      if (assignmentsResult.status === "fulfilled") {
        const next: Record<string, Record<string, number>> = {};
        for (const item of assignmentsResult.value) (next[item.slideId] ??= {})[item.userId] = item.groupNumber;
        setGroupAssignments(next);
      } else errors.push("Gruppenzuteilungen");
      setDataSyncError(errors.length ? `${errors.join(", ")} konnten nicht abgeglichen werden. Erneuter Versuch läuft.` : "");
      if (!errors.length) setLastSyncedAt(Date.now());
    });
    requestSnapshot.current = scheduler.request;
    setRealtimeStatus("CONNECTING");
    const channel = subscribeToSession(
      sessionId,
      () => scheduler.request(),
      () => scheduler.request(),
      (status) => {
        if (!active) return;
        setRealtimeStatus(status);
        // Close the subscribe/snapshot gap and repair missed events after reconnect.
        if (status === "SUBSCRIBED") scheduler.request();
      },
      () => scheduler.request(),
    );
    const pollTimer = window.setInterval(() => scheduler.request(false), 3500);
    const refreshOnResume = () => {
      setIsOnline(navigator.onLine);
      if (navigator.onLine && document.visibilityState === "visible") scheduler.request();
    };
    window.addEventListener("online", refreshOnResume);
    window.addEventListener("offline", refreshOnResume);
    window.addEventListener("focus", refreshOnResume);
    document.addEventListener("visibilitychange", refreshOnResume);
    scheduler.request();

    if (supabase) {
      const client = supabase;
      setPrivateQuizKeys([]);
      void (async () => {
        const result = await client.from("teacher_quiz_keys").select("slide_id,correct_index,correct_indices,explanation")
          .eq("presentation_id", session.presentationId);
        let rows: Array<{ slide_id: unknown; correct_index: unknown; correct_indices?: unknown; explanation: unknown }> | null = result.data;
        let keyError = result.error;
        // An unmigrated installation still supports its original single-answer keys.
        if (keyError && (keyError.code === "42703" || keyError.code === "PGRST204")) {
          const legacyResult = await client.from("teacher_quiz_keys").select("slide_id,correct_index,explanation")
            .eq("presentation_id", session.presentationId);
          rows = legacyResult.data;
          keyError = legacyResult.error;
        }
        if (!active) return;
        if (keyError) {
          setQuizKeyNotice("Private Quiz-Schlüssel nicht verfügbar. Prüfe die Datenbankkonfiguration und die Lehrkraft-RLS.");
          return;
        }
        const keys: PrivateQuizKey[] = [];
        for (const row of rows ?? []) {
          const values: unknown = row.correct_indices;
          const legacy = row.correct_index;
          const candidates: unknown[] = Array.isArray(values) ? values : values == null ? [legacy] : [];
          if (candidates.some((value) => typeof value !== "number" || !Number.isInteger(value) || value < 0)) continue;
          keys.push({ slideId: String(row.slide_id), correctIndices: [...new Set(candidates as number[])], explanation: String(row.explanation ?? "") });
        }
        setPrivateQuizKeys(keys);
        setQuizKeyNotice("");
      })();
    }
    return () => {
      active = false;
      scheduler.close();
      requestSnapshot.current = () => {};
      window.clearInterval(pollTimer);
      window.removeEventListener("online", refreshOnResume);
      window.removeEventListener("offline", refreshOnResume);
      window.removeEventListener("focus", refreshOnResume);
      document.removeEventListener("visibilitychange", refreshOnResume);
      if (supabase) void supabase.removeChannel(channel);
    };
  }, [session?.id, session?.presentationId]);

  const start = useCallback(async () => {
    if (startLock.current) return;
    startLock.current = true;
    setBusy(true);
    setError("");
    try {
      const checkedPresentation = await onPrepareStart();
      const studentSafePresentation = stripPrivateAnswerFields(checkedPresentation) as Presentation;
      const created = await createClassSession(studentSafePresentation);
      try { sessionStorage.setItem(storageKey, created.id); } catch { /* no storage */ }
      setSession(created);
      setNotice(created.activityStatus === "idle" ? "Sitzung erstellt. Teile den Code und starte die zeitbegrenzte Aktivität erst nach dem Beitritt der Klasse." : "Sitzung gestartet. Teile den Code mit deiner Klasse.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Die Sitzung konnte nicht gestartet werden.");
    } finally {
      startLock.current = false;
      setBusy(false);
    }
  }, [presentation, storageKey, onPrepareStart]);

  async function patch(p: Partial<Pick<ClassSession, "status" | "currentSlideIndex" | "activityStatus">>) {
    if (!session || sessionUpdateLock.current || ending) return;
    sessionUpdateLock.current = true;
    setUpdatingSession(true);
    setError("");
    requestSnapshot.current();
    try {
      const updated = await updateClassSession(session.id, p, session.syncUpdatedAt);
      setSession(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Die Sitzung konnte nicht aktualisiert werden.");
    } finally {
      sessionUpdateLock.current = false;
      setUpdatingSession(false);
      requestSnapshot.current();
    }
  }

  async function endSession() {
    if (!session || session.status === "ended" || ending || sessionUpdateLock.current) return;
    if (!window.confirm("Sitzung jetzt wirklich beenden? Teilnehmende können danach keine Antworten mehr senden.")) return;
    sessionUpdateLock.current = true;
    setEnding(true);
    setError("");
    requestSnapshot.current();
    try {
      const updated = await updateClassSession(session.id, { status: "ended", activityStatus: "ended" }, session.syncUpdatedAt);
      setSession(updated);
      setNotice("Die Live-Sitzung wurde beendet.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Die Sitzung konnte nicht beendet werden.");
    } finally {
      sessionUpdateLock.current = false;
      setEnding(false);
      requestSnapshot.current();
    }
  }

  function closeLive() {
    if (session && session.status !== "ended" && !window.confirm("Deine Klasse bleibt in der laufenden Sitzung, wenn du zum Editor zurückkehrst. Wirklich verlassen?")) return;
    onClose();
  }

  const exitPresentation = useCallback(() => {
    presentationModeRef.current = false;
    setIsFullscreen(false);
    setIsNativeFullscreen(false);
    if (document.fullscreenElement === liveRootRef.current && document.exitFullscreen) {
      void document.exitFullscreen().catch(() => {});
    }
  }, []);

  async function toggleFullscreen() {
    if (presentationModeRef.current) { exitPresentation(); return; }
    const root = liveRootRef.current;
    if (!root) return;
    presentationModeRef.current = true;
    setIsFullscreen(true);
    try {
      // Keep a full-viewport slide-only mode if the API is unavailable or denied.
      if (root.requestFullscreen) {
        await root.requestFullscreen();
        if (!presentationModeRef.current && document.fullscreenElement === root) await document.exitFullscreen();
      }
    } catch { /* CSS viewport fallback remains available. */ }
  }

  useEffect(() => {
    const root = liveRootRef.current;
    const syncFullscreen = () => {
      setIsNativeFullscreen(Boolean(root && document.fullscreenElement === root));
      if (document.fullscreenElement === root) enteredNativeFullscreen.current = true;
      else if (enteredNativeFullscreen.current) {
        enteredNativeFullscreen.current = false;
        // Includes the browser's own Escape and fullscreen-exit controls.
        if (presentationModeRef.current) {
          presentationModeRef.current = false;
          setIsFullscreen(false);
        }
      }
    };
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => {
      document.removeEventListener("fullscreenchange", syncFullscreen);
      if (root && document.fullscreenElement === root && document.exitFullscreen) void document.exitFullscreen().catch(() => {});
    };
  }, []);

  async function evaluate(response: StudentResponse) {
    setEvaluating(response.id);
    setError("");
    setEvaluation(null);
    try {
      const slide = presentation.slides.find((item) => item.id === response.slideId);
      const result = await requestAiEvaluation({
        answer: response.answerText || JSON.stringify(response.answerJson),
        question: slide?.content.prompt || slide?.content.question || slide?.title || "Aufgabe",
        criteria: slide?.content.criteria || ["Fachliche Richtigkeit", "Begründung"],
        maxPoints: slide?.content.maxPoints || 4,
      });
      setEvaluation(result.evaluation);
      setScore(String(result.evaluation.score));
      setFeedback(result.evaluation.feedback);
      setSelected(response.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Die KI-Bewertung ist fehlgeschlagen.");
    } finally {
      setEvaluating("");
    }
  }

  async function saveReview() {
    const response = responses.find((item) => item.id === selected);
    if (!response || reviewLock.current) return;
    reviewLock.current = true;
    setReviewBusy(true);
    try {
      requestSnapshot.current();
      await updateTeacherReview(response.id, Number(score) || 0, feedback);
      update({ ...response, score: Number(score) || 0, feedback, reviewed: true });
      requestSnapshot.current();
      setNotice("Lehrerkorrektur gespeichert.");
    } catch (e) {
      requestSnapshot.current();
      setError(e instanceof Error ? e.message : "Korrektur konnte nicht gespeichert werden.");
    } finally {
      reviewLock.current = false;
      setReviewBusy(false);
    }
  }

  async function releaseReview(response: StudentResponse) {
    if (!supabase || reviewLock.current || !response.reviewed) return;
    if (!window.confirm("Bewertung und Rückmeldung entfernen und diese Antwort zur Korrektur freigeben?")) return;
    reviewLock.current = true;
    setReviewBusy(true);
    setError("");
    requestSnapshot.current();
    try {
      const { data, error: updateError } = await supabase.from("student_responses")
        .update({ score: null, feedback: null, ai_evaluation: null, reviewed: false })
        .eq("id", response.id).select("id").maybeSingle();
      if (updateError) throw new Error(updateError.message);
      if (!data) throw new Error("Die Antwort wurde nicht freigegeben. Bitte prüfe deine Berechtigung.");
      setResponses((previous) => previous.map((item) => item.id === response.id
        ? { ...item, score: null, feedback: null, reviewed: false } : item));
      if (selectedRef.current === response.id) {
        setScore("");
        setFeedback("");
        setEvaluation(null);
      }
      setNotice("Bewertung entfernt. Die Antwort ist zur Korrektur freigegeben.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Die Bewertung konnte nicht entfernt werden.");
    } finally {
      requestSnapshot.current();
      reviewLock.current = false;
      setReviewBusy(false);
    }
  }

  async function copyCode() {
    if (!session) return;
    try {
      await navigator.clipboard.writeText(session.joinCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("Der Code konnte nicht kopiert werden.");
    }
  }

  const currentIndex = session?.currentSlideIndex ?? 0;
  const current = presentation.slides[currentIndex];
  const clockKey = `${session?.id}|${session?.status}|${session?.activityStatus}|${session?.activityDeadline}|${isOnline}`;
  useEffect(() => {
    setClock(null);
    if (!session?.activityDeadline || session.status !== "live" || session.activityStatus !== "running" || !isOnline) return;
    let active = true, revision = 0;
    const refresh = (clear = false) => {
      const request = ++revision;
      if (clear) setClock(null);
      void getServerClock().then(sample => {
        if (active && request === revision) setClock({ key: clockKey, sample });
      }).catch(() => { if (active && request === revision) setClock(null); });
    };
    const resume = () => {
      if (!navigator.onLine || document.visibilityState !== "visible") { revision += 1; setClock(null); }
      else refresh(true);
    };
    if (document.visibilityState === "visible") refresh();
    const ticker = window.setInterval(() => setClockTick(value => value + 1), 1000);
    const refresher = window.setInterval(() => { if (navigator.onLine && document.visibilityState === "visible") refresh(); }, 15_000);
    window.addEventListener("online", resume); window.addEventListener("offline", resume); window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      active = false; revision += 1; window.clearInterval(ticker); window.clearInterval(refresher);
      window.removeEventListener("online", resume); window.removeEventListener("offline", resume); window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [clockKey]);
  const timed = typeof current?.content.timeLimitSeconds === "number";
  const runningTimer = session?.status === "live" && session?.activityStatus === "running";
  const deadline = session?.activityDeadline ? Date.parse(session.activityDeadline) : NaN;
  const serverNow = clock?.key === clockKey ? estimateServerTime(clock.sample) : null;
  const remainingMs = runningTimer ? (Number.isFinite(deadline) && serverNow !== null ? Math.max(0, deadline - serverNow) : null) : session?.activityRemainingMs ?? null;
  const remainingSeconds = remainingMs !== null && Number.isFinite(remainingMs) ? Math.max(0, Math.ceil(remainingMs / 1000)) : null;
  const timeText = remainingSeconds === null ? "Zeitstand nicht verfügbar" : [Math.floor(remainingSeconds / 3600), Math.floor(remainingSeconds / 60) % 60, remainingSeconds % 60].map(part => String(part).padStart(2,"0")).join(":");
  const timerLabel = !session || session.status === "ended" ? "Beendet" : runningTimer ? remainingSeconds === 0 ? "Zeit abgelaufen" : "Restzeit (ca.)" : session.activityStatus === "idle" ? "Bereit – noch nicht gestartet" : "Pausiert";
  const previousSlideIndex = useRef(currentIndex);
  const slideDirection = currentIndex < previousSlideIndex.current ? "back" : "forward";
  useEffect(() => { previousSlideIndex.current = currentIndex; }, [currentIndex]);
  const visibleResponses = responses.slice(-MAX_VISIBLE_RESPONSES);
  const currentSelectedResponse = responses.find((item) => item.id === selected);
  const currentSlideResponses = current ? responses.filter((response) => response.slideId === current.id) : [];
  const currentSlideIsInteractive = Boolean(current && ["multiple_choice", "poll", "free_text", "worksheet", "photo_task", "group_work", "mindmap", "brainstorm", "wordcloud"].includes(current.type));
  const currentOptions = Array.isArray(current?.content.options) && current.content.options.every((item) => typeof item === "string") ? current.content.options : [];
  const currentQuizKey = current ? privateQuizKeys.find((item) => item.slideId === current.id && item.correctIndices.length > 0 && item.correctIndices.every((index) => index < currentOptions.length)) : undefined;
  const optionCounts = currentOptions.map((label, index) => ({
    label,
    count: currentSlideResponses.filter((response) => choiceIndicesFor(response, currentOptions)?.includes(index)).length,
    correct: currentQuizKey?.correctIndices.includes(index),
  }));
  const liveAnswerItems = currentSlideResponses.map((response) => ({
    text: safeText(responseText(response), 320).trim() || (response.mediaPath ? "Bildantwort übermittelt" : "Antwort übermittelt"),
    nickname: safeText(response.nickname, 24).trim() || "Teilnehmer",
  })).filter((item) => item.text);
  const ideasByResponse = currentSlideResponses.flatMap((response) => ideasFor(response).map((idea) => ({ idea, nickname: safeText(response.nickname, 24).trim() || "Teilnehmer" })));
  const legacyFilter = presentation as Presentation & { wordFilter?: unknown; settings?: { wordFilter?: unknown } };
  const frequencyWords = wordFrequencies(currentSlideResponses, current?.content.wordFilter ?? legacyFilter.wordFilter ?? legacyFilter.settings?.wordFilter);
  const backgroundImage = (presentation as Presentation & { backgroundImage?: string }).backgroundImage;
  const visibleRanking = ranking?.sessionId === session?.id && ranking?.slideId === current?.id
    ? ranking : { rows: [], loading: true, error: false };
  const assignment = current ? groupAssignments[current.id] : undefined;
  const assignedGroups = assignment ? [...new Set(Object.values(assignment))].sort((a, b) => a - b) : [];
  const realtimeDisconnected = !isOnline || ["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(realtimeStatus);

  const isQuestionSlide = current?.type === "multiple_choice" || current?.type === "drawing";
  const revealKey = `${session?.id}|${current?.id}`;
  const isLastSlide = currentIndex >= presentation.slides.length - 1;

  function openReveal() {
    if (!session || !current || session.status === "ended") return;
    revealed.current.add(revealKey);
    setReveal(revealKey);
    // Nach der Auflösung darf niemand mehr antworten.
    if (current.type === "multiple_choice" && session.status === "live" && session.activityStatus === "running") {
      pausedByReveal.current = true;
      void patch({ activityStatus: "paused" });
    }
  }
  function goTo(index: number) {
    setReveal(null);
    const resume = pausedByReveal.current;
    pausedByReveal.current = false;
    void patch({ currentSlideIndex: index, ...(resume ? { activityStatus: "running" as const } : {}) });
  }
  function goNext() {
    if (isQuestionSlide && session?.activityStatus !== "idle" && !revealed.current.has(revealKey)) openReveal();
    else if (!isLastSlide) goTo(currentIndex + 1);
  }
  function closeReveal() {
    setReveal(null);
    if (pausedByReveal.current) { pausedByReveal.current = false; void patch({ activityStatus: "running" }); }
  }

  // Wie bei Kahoot: Zeit um oder alle haben geantwortet -> Ergebnisse automatisch zeigen.
  const everyoneAnswered = participants.length > 0 && currentSlideResponses.length >= participants.length;
  const autoReveal = current?.type === "multiple_choice" && runningTimer && (remainingSeconds === 0 || everyoneAnswered);
  useEffect(() => {
    if (autoReveal && !updatingSession && !revealed.current.has(revealKey)) openReveal();
  }, [autoReveal, updatingSession, revealKey]);

  useEffect(() => {
    if (!session?.id || current?.type !== "results" || !supabase) return;
    const client = supabase;
    const sessionId = session.id;
    const slideId = current.id;
    let active = true;
    let inFlight = false;
    setRanking({ sessionId, slideId, rows: [], loading: true, error: false });
    const refresh = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const { data, error: rankingError } = await client.rpc("get_session_ranking", { p_session_id: sessionId });
        if (rankingError) throw rankingError;
        if (!active) return;
        const rows: RankingEntry[] = (Array.isArray(data) ? data : []).flatMap((item: unknown) => {
          if (!item || typeof item !== "object") return [];
          const row = item as Record<string, unknown>;
          const count = Number(row.correct_count);
          const nickname = safeText(row.nickname, 24).trim();
          if (!nickname || !Number.isFinite(count) || count < 0) return [];
          // Avatars are displayed as text only, never fetched as external URLs.
          const avatar = safeText(row.avatar, 16).replace(/[\u0000-\u001f\u007f]/g, "").trim();
          return [{ nickname, avatar: /[:/\\]/.test(avatar) ? "" : avatar, correctCount: Math.trunc(count), points: Number(row.points) || 0, streak: Number(row.streak) || 0 }];
        }).sort((a: RankingEntry, b: RankingEntry) => b.points - a.points);
        setRanking({ sessionId, slideId, rows, loading: false, error: false });
      } catch {
        if (active) setRanking({ sessionId, slideId, rows: [], loading: false, error: true });
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3500);
    const resume = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [session?.id, current?.id, current?.type]);

  useEffect(() => {
    if (!session) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && presentationModeRef.current) {
        event.preventDefault();
        exitPresentation();
        return;
      }
      if (session.status === "ended") return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "ArrowLeft" && currentIndex > 0) {
        event.preventDefault();
        void patch({ currentSlideIndex: currentIndex - 1 });
      } else if (event.key === "ArrowRight" && !reveal) {
        event.preventDefault();
        goNext();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [session, currentIndex, presentation.slides.length, ending, exitPresentation, reveal]);

  async function assignGroups() {
    if (!session || !current || !supabase) return;
    const size = Math.max(2, Math.min(12, Math.trunc(groupSize) || 4));
    setGroupSize(size);
    let roster: LiveParticipant[];
    try {
      roster = await listSessionParticipants(session.id);
      setParticipants(roster);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Die Teilnehmerliste konnte nicht aktualisiert werden.");
      return;
    }
    const nextAssignment = buildGroupAssignment(session.id, current.id, roster, size);
    try {
      requestSnapshot.current();
      await saveGroupAssignments(session.id, current.id, nextAssignment);
      setGroupAssignments((previous) => ({ ...previous, [current.id]: nextAssignment }));
    } catch (e) {
      requestSnapshot.current();
      setError(e instanceof Error ? e.message : "Die Gruppenzuteilung konnte nicht gespeichert werden. Der tatsächliche Stand wird erneut geladen.");
      return;
    }
    requestSnapshot.current();
    setGroupsForSlide(current.id);
  }

  async function shareAggregatedResults() {
    if (sharingResultsLock.current) return;
    const resultsSlide = current?.type === "results" ? current : presentation.slides.find((slide) => slide.type === "results");
    if (!resultsSlide) {
      setShareNotice("Füge der Präsentation zuerst eine Ergebnisse-Folie hinzu.");
      return;
    }
    sharingResultsLock.current = true;
    setSharingResults(true);
    setShareNotice("");
    try {
      const safeResults: SharedSlideResult[] = presentation.slides
        .filter((slide) => ["multiple_choice", "poll", "mindmap", "brainstorm", "wordcloud", "group_work", "free_text", "worksheet", "photo_task"].includes(slide.type))
        .map((slide) => {
          const slideResponses = responses.filter((response) => response.slideId === slide.id);
          if (slide.type === "multiple_choice" || slide.type === "poll") {
            const options = Array.isArray(slide.content.options) ? slide.content.options.filter((option): option is string => typeof option === "string") : [];
            return { slideId: slide.id, title: safeText(slide.title, 160), responseCount: slideResponses.length, options: options.map((label, index) => ({ label: safeText(label, 200), count: slideResponses.filter((response) => choiceIndicesFor(response, options)?.includes(index)).length })) };
          }
          return { slideId: slide.id, title: safeText(slide.title, 160), responseCount: slideResponses.length };
        });
      await onShareResults(resultsSlide.id, safeResults);
      setShareNotice("Aggregierte, lösungsschlüsselfreie Resultate wurden in der Ergebnisse-Folie gespeichert und mit verbundenen Connect-Geräten synchronisiert.");
    } catch (e) {
      setShareNotice(e instanceof Error ? e.message : "Die aggregierten Resultate konnten nicht geteilt werden.");
    } finally {
      sharingResultsLock.current = false;
      setSharingResults(false);
    }
  }

  async function summarizeResponses() {
    if (visibleResponses.length === 0) return;
    setSummarizing(true);
    setSummaryError("");
    setSummary(null);
    const payload = visibleResponses.map((response, index) => ({
      nickname: safeText(response.nickname, 24).trim() || `Teilnehmer ${index + 1}`,
      answer: safeText(responseText(response), 1200),
    }));
    try {
      const result = await groqProxy<{
        summary?: unknown;
        themes?: unknown;
        openQuestions?: unknown;
      }>("summarize", { responses: payload });
      setSummary({
        summary: safeText(result?.summary, 4000),
        themes: safeTextList(result?.themes),
        openQuestions: safeTextList(result?.openQuestions),
      });
    } catch (e) {
      setSummaryError(e instanceof Error ? e.message : "Die Zusammenfassung ist fehlgeschlagen.");
    } finally {
      setSummarizing(false);
    }
  }

  async function showStudentPhoto(response: StudentResponse) {
    if (!response.mediaPath) return;
    setSigningPhoto(response.id);
    setSignedPhoto(null);
    setHandwriting(null);
    setPhotoError("");
    setHandwritingError("");
    try {
      const url = await createSignedStudentPhotoUrl(response.mediaPath, 300);
      setSignedPhoto({ responseId: response.id, url });
    } catch (e) {
      setPhotoError(e instanceof Error ? e.message : "Das Antwortbild konnte nicht geladen werden.");
    } finally {
      setSigningPhoto("");
    }
  }

  async function readHandwriting(response: StudentResponse, imageUrl: string) {
    setReadingHandwriting(response.id);
    setHandwriting(null);
    setHandwritingError("");
    try {
      const result = await groqProxy<{
        text?: unknown;
        confidence?: unknown;
        unclearParts?: unknown;
      }>("read_handwriting", { imageUrl });
      const confidence = typeof result?.confidence === "number" && Number.isFinite(result.confidence)
        ? Math.max(0, Math.min(1, result.confidence))
        : undefined;
      setHandwriting({
        responseId: response.id,
        result: {
          text: safeText(result?.text),
          unclearParts: safeTextList(result?.unclearParts),
          confidence,
        },
      });
    } catch (e) {
      setHandwritingError(e instanceof Error ? e.message : "Die Handschrift konnte nicht gelesen werden.");
    } finally {
      setReadingHandwriting("");
    }
  }

  const joinUrl = (() => {
    try {
      const url = new URL(connectBase, location.origin);
      url.searchParams.set("code", session?.joinCode ?? "");
      return url.toString();
    } catch {
      return `${location.origin}/?code=${session?.joinCode ?? ""}`;
    }
  })();

  return (
    <div className="live-overlay" ref={liveRootRef}>
      {!isFullscreen && <>
      <header className="live-top">
        <button className="live-brand" onClick={closeLive}>
          <span className="brand-symbol small">P</span> PLEXIA <span className="brand-light">LIVE</span>
        </button>
        <div className="live-status">
          <i className={session?.status === "live" ? "dot green" : "dot"} />
          {session ? session.status === "live" ? "Sitzung live" : session.status === "paused" ? "Sitzung pausiert" : "Sitzung beendet" : "Nicht gestartet"}
        </div>
        {session && <div className={`live-realtime ${isOnline && realtimeStatus === "SUBSCRIBED" ? "connected" : realtimeDisconnected ? "disconnected" : ""}`} title={realtimeDisconnected ? "Live-Push nicht verfügbar; bei bestehender Internetverbindung wird regelmäßig abgeglichen." : undefined}><i />{!isOnline ? "Offline" : realtimeStatus === "SUBSCRIBED" ? "Live-Push verbunden" : realtimeDisconnected ? "Live-Push unterbrochen" : "Verbinde…"}</div>}
        {session && <button className="icon-button live-fullscreen" onClick={() => void toggleFullscreen()} aria-label="Vollbild starten; mit Escape verlassen" title="Vollbild starten; mit Escape verlassen"><Maximize2 size={18} /></button>}
        <button className="icon-button live-close" onClick={closeLive} aria-label="Live-Ansicht schließen"><X size={20} /></button>
      </header>

      {saveError && <div className="notice warning" role="alert"><strong>Änderungen nicht gespeichert</strong><span>Die Liveansicht zeigt den zuletzt bestätigten Stand. {saveError} Falls eine laufende Sitzung Änderungen an Quizantworten oder Lösungen blockiert, beende sie und speichere erneut.</span></div>}
      {!hasSupabaseConfig ? (
        <main className="live-unconfigured">
          <div className="live-setup-icon"><Radio size={26} /></div>
          <p className="eyebrow">LIVE-UNTERRICHT</p>
          <h1>Deine Klasse ist nur einen Code entfernt.</h1>
          <p>Für echte Live-Sitzungen brauchst du eine Supabase-Konfiguration. Ohne Backend werden keine Sitzungen, QR-Codes oder Schülerantworten vorgetäuscht.</p>
          <div className="notice warning"><strong>Einrichtung erforderlich</strong><span>Setze <code>VITE_SUPABASE_URL</code> und <code>VITE_SUPABASE_ANON_KEY</code>, melde dich an und konfiguriere die PLEXIA-Datenbank sowie Realtime.</span></div>
          <button className="button secondary" onClick={onClose}>Zurück zum Editor</button>
        </main>
      ) : restoring ? (
        <main className="live-launch"><p role="status">Gespeicherte Sitzung wird geprüft …</p></main>
      ) : restoreError ? (
        <main className="live-launch"><div className="notice warning" role="alert"><strong>Sitzung konnte nicht wiederhergestellt werden</strong><span>{restoreError}</span></div><button className="button secondary" onClick={() => setRestoreAttempt((value) => value + 1)}>Erneut versuchen</button><button className="button secondary" onClick={forgetSavedSession}>Gespeicherte Sitzung vergessen</button><button className="text-button" onClick={onClose}>Zurück zum Editor</button></main>
      ) : !session ? (
        <main className="live-launch">
          <div className="live-preview-card">
            <div className="live-preview-top"><span><i className="dot green" /> BEREIT ZUM TEILEN</span><span>{presentation.slides.length} Folien</span></div>
            <div className="live-preview-canvas">{current && <SlideStage slide={current} backgroundImage={backgroundImage} preview />}</div>
            <h2>{presentation.title}</h2>
            <p>{presentation.description || "Interaktive Präsentation für deine Klasse."}</p>
            <button className="button primary large" onClick={() => void start()} disabled={busy}>{busy ? <LoaderCircle className="spin" size={19} /> : <Radio size={19} />} Live-Sitzung starten</button>
            <small><Users size={14} /> Deine Klasse tritt über QR-Code oder Beitrittscode bei.</small>
          </div>
          <button className="text-button" onClick={closeLive}>Abbrechen</button>
        </main>
      ) : (
        <main className="live-content">
          <section className="live-stage-column">
            <div className="live-toolbar">
              <div className="live-heading"><span className={`live-chip ${session.status}`}><i className="dot" /> {session.status === "live" ? "LIVE" : session.status === "paused" ? "PAUSIERT" : "BEENDET"}</span><strong>{presentation.title}</strong><span className="live-audience"><Users size={15} /> {participants.length} beigetreten · {currentSlideResponses.length} Antworten</span></div>
              <div className="live-session-controls">
                {session.status !== "ended" && <button className="button secondary small-button" onClick={() => void patch({ status: session.status === "paused" ? "live" : "paused" })} disabled={updatingSession || ending}>{session.status === "paused" ? <CirclePlay size={16} /> : <CirclePause size={16} />} {session.status === "paused" ? "Fortsetzen" : "Pausieren"}</button>}
                {session.status === "ended" && <button className="button secondary small-button" onClick={forgetSavedSession} disabled={sharingResults}>Neue Sitzung vorbereiten</button>}
                {session.status !== "ended" && <button className="button danger-button small-button" onClick={() => void endSession()} disabled={ending || updatingSession}>{ending ? <LoaderCircle className="spin" size={14} /> : <Square size={14} />} {ending ? "Wird beendet…" : "Sitzung beenden"}</button>}
              </div>
            </div>
            <div className="live-slide-frame">{current && <div key={`${session.id}-${current.id}`} className={`live-slide-transition ${slideDirection}`}><div className={`live-stage-with-response-overlay${["standard", "video"].includes(current.type) ? "" : ` live-stacked stacked-${current.type}`}${current.elements.length ? " has-elements" : ""}`}><SlideStage slide={current} backgroundImage={backgroundImage} preview />{current.type === "drawing" ? <DrawingStage sessionId={session.id} slideId={current.id} prompt={safeText(current.content.prompt, 200)} running={session.status === "live" && session.activityStatus === "running"} /> : <LiveSlideOverlay slide={current} responseCount={currentSlideResponses.length} frequencyWords={frequencyWords} ideas={ideasByResponse} answers={liveAnswerItems} optionCounts={optionCounts} ranking={visibleRanking} showAvatars={presentation.participation?.avatarsEnabled === true} />}</div></div>}</div>
            <div className="live-slide-nav" aria-label="Foliennavigation">
              <button className="button secondary" disabled={currentIndex <= 0 || session.status === "ended" || updatingSession} onClick={() => void patch({ currentSlideIndex: currentIndex - 1 })}>← Zurück</button>
              <span>Folie <b>{currentIndex + 1}</b> / {presentation.slides.length}</span>
              <button className="button primary" disabled={(isLastSlide && !isQuestionSlide) || session.status === "ended" || updatingSession} onClick={goNext}>{isQuestionSlide && !revealed.current.has(revealKey) ? "Ergebnisse →" : "Weiter →"}</button>
            </div>
            <div className="activity-control">
              <div className="activity-title"><Activity size={18} /><div><strong>Interaktion</strong><small>{session.activityStatus === "running" ? "Aktivität läuft" : "Aktivität pausiert oder wartet"}</small>{timed && <small role="timer" title="Frist und Uhrzeit werden vom Server abgeglichen; die Anzeige kann sich durch Netzwerklaufzeit geringfügig unterscheiden.">{timerLabel}: {timeText}{realtimeDisconnected ? " · Verbindung prüfen" : ""}</small>}</div></div>
              <QuizMusic playing={session.status === "live" && session.activityStatus === "running"} />
              <button className={`button ${session.activityStatus === "running" ? "secondary" : "mint-button"}`} disabled={session.status === "ended" || updatingSession || ending} onClick={() => void patch({ activityStatus: session.activityStatus === "running" ? "paused" : "running" })}>{session.activityStatus === "running" ? <><CirclePause size={16} /> Aktivität pausieren</> : <><CirclePlay size={16} /> Aktivität starten</>}</button>
            </div>
          </section>

          <aside className="live-sidebar">
            <section className="join-card">
              <div className="join-card-title"><QrCode size={17} /><strong>Klasse beitreten</strong></div>
              <div className="qr-wrap"><QRCodeSVG value={joinUrl} size={144} level="M" includeMargin fgColor="#352376" bgColor="#fff" /></div>
              <span className="join-label">DEIN BEITRITTS-CODE</span>
              <div className="join-code"><strong>{session.joinCode}</strong><button className="icon-button" onClick={() => void copyCode()} aria-label="Code kopieren">{copied ? <Check size={18} /> : <Copy size={18} />}</button></div>
              {copied && <small className="copied-message">Code in die Zwischenablage kopiert</small>}
              <a href={joinUrl} target="_blank" rel="noreferrer" className="join-link">Teilnahmeseite öffnen <ExternalLink size={13} /></a>
              <label className="join-base-field">Connect-Adresse<input type="url" value={connectBase} onChange={(e) => { setConnectBase(e.target.value); localStorage.setItem("plexia.connect-url", e.target.value); }} placeholder="https://connect.deine-schule.de" /><small>Die URL wird lokal gespeichert, nicht der Zugangscode.</small></label>
            </section>

            <section className="responses-panel">
              <div className="responses-heading">
                <div><h3>Antworten & Beiträge</h3><small>{currentSlideResponses.length} auf dieser Folie · {responses.length} insgesamt</small></div>
                <div className="live-response-meta">
                  <span className={`live-sync-pill ${dataSyncError ? "error" : ""}`} title={dataSyncError || (lastSyncedAt ? `Letzter Abgleich ${new Date(lastSyncedAt).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}` : "Datenabgleich läuft") }><i />{!isOnline ? "Offline" : dataSyncError ? "Sync prüfen" : lastSyncedAt ? "Auto-Sync" : "Verbinde…"}</span>
                  <span className="response-count"><Users size={15} />{currentSlideResponses.length}</span>
                </div>
              </div>

              {dataSyncError && <p className="live-inline-error" role="alert">{dataSyncError}</p>}
              <section className="live-roster" aria-label="Teilnehmendenliste">
                <div className="live-roster-heading"><strong>Deine Klasse</strong><span>{participants.length} beigetreten</span></div>
                {!participants.length ? <div className="live-roster-empty"><Users size={17} /><span>Noch niemand beigetreten. Die Liste aktualisiert sich automatisch.</span></div> : (
                  <ul className="live-roster-list">
                    {participants.map((participant, index) => {
                      const hasAnswered = currentSlideResponses.some((response) => response.participantId === participant.userId);
                      const nickname = safeText(participant.nickname, 24).trim() || `Teilnehmer ${index + 1}`;
                      const joined = new Date(participant.joinedAt);
                      const joinedText = Number.isNaN(joined.getTime()) ? "" : `seit ${joined.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}`;
                      return <li key={participant.userId} className="live-roster-person">
                        <span className={`roster-avatar avatar-${index % 6}`}>{nickname.charAt(0).toLocaleUpperCase("de-DE")}</span>
                        <span className="roster-person-name"><strong>{nickname}</strong><small>{joinedText || "Teilnahme bestätigt"}</small></span>
                        <span className={`roster-answer ${hasAnswered ? "answered" : currentSlideIsInteractive ? "waiting" : "joined"}`}>
                          {hasAnswered ? <><Check size={13} /> Antwort da</> : currentSlideIsInteractive ? "Noch offen" : "Dabei"}
                        </span>
                      </li>;
                    })}
                  </ul>
                )}
                <small className="live-roster-note">Zeigt Beitritte, nicht den Online-Status; die Antwortmarkierung bezieht sich auf die aktuelle Folie.</small>
              </section>

              {current && (current.type === "multiple_choice" || current.type === "poll") && <section className="live-ai-panel" aria-live="polite">
                <div className="live-ai-title"><Activity size={15} /><strong>{current.type === "multiple_choice" ? "Live-Quiz-Auswertung" : "Live-Umfrage"}</strong></div>
                <p>{currentSlideResponses.length} Antworten zu „{current.title}“. Nur für die Lehrkraft sichtbar.</p>
                {optionCounts.length ? optionCounts.map((option) => <div key={option.label} style={{ margin: "9px 0" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
                    <strong>{option.label}{option.correct ? " · richtig (Lehrkraft)" : ""}</strong><span>{option.count} · {currentSlideResponses.length ? Math.round(option.count / currentSlideResponses.length * 100) : 0}%</span>
                  </div>
                  <div style={{ height: 8, borderRadius: 8, background: "#ffc952", overflow: "hidden", marginTop: 4 }}>
                    <div style={{ height: "100%", width: `${currentSlideResponses.length ? option.count / currentSlideResponses.length * 100 : 0}%`, background: option.correct ? "#352376" : "#5638bd", transition: "width .25s ease" }} />
                  </div>
                </div>) : <p>Für diese Folie sind keine Auswahloptionen hinterlegt.</p>}
                {current.type === "multiple_choice" && currentQuizKey
                  ? <p><strong>Auswertung:</strong> {currentSlideResponses.filter((response) => exactlyMatchesQuizKey(response, currentOptions, currentQuizKey)).length} von {currentSlideResponses.length} richtig (alle und nur die richtigen Optionen).{currentQuizKey.explanation && <> <strong>Erklärung:</strong> {currentQuizKey.explanation}</>}</p>
                  : current.type === "multiple_choice" && <p className="live-ai-empty">Kein privater Lösungsschlüssel verfügbar; die Verteilung wird ohne Richtig/Falsch-Auswertung angezeigt.{quizKeyNotice && <> {quizKeyNotice}</>}</p>}
              </section>}

              {current && ["mindmap", "brainstorm", "wordcloud"].includes(current.type) && <section className="live-ai-panel" aria-live="polite">
                <div className="live-ai-title"><Sparkles size={15} /><strong>{current.type === "mindmap" ? "Gemeinsame Mindmap" : current.type === "wordcloud" ? "Live-Wortwolke" : "Ideen aus der Klasse"}</strong></div>
                <p>{currentSlideResponses.length} Teilnehmende · {ideasByResponse.length} Ideen — aktualisiert sich mit Antworten.</p>
                {current.type === "wordcloud"
                  ? frequencyWords.length ? <div style={{ display: "flex", alignItems: "center", justifyContent: "center", flexWrap: "wrap", gap: 9, minHeight: 115, padding: 12, borderRadius: 10, background: "var(--surface)" }}>{frequencyWords.map(({ word, count }) => <span key={word} title={`${count}× genannt`} style={{ color: count > 1 ? "var(--purple)" : "var(--ink)", fontWeight: 700, fontSize: `${Math.min(28, 12 + count * 4)}px`, padding: "3px 7px" }}>{word}<small style={{ fontSize: 10, marginLeft: 3 }}>×{count}</small></span>)}</div> : <p className="live-ai-empty">Noch keine verwertbaren Wörter.</p>
                  : current.type === "mindmap" ? <div style={{ display: "flex", alignItems: "center", justifyContent: "center", flexWrap: "wrap", gap: 8, minHeight: 110, padding: 12, borderRadius: 10, background: "var(--surface)" }}><strong style={{ borderRadius: 24, padding: "10px 14px", background: "#5638bd", color: "#fff" }}>{safeText(current.content.prompt || current.title, 150)}</strong>{ideasByResponse.map(({ idea, nickname }, index) => <span key={`${index}-${idea}`} title={nickname} style={{ borderRadius: 20, padding: "7px 11px", background: index % 2 ? "#ffc952" : "#5638bd", color: index % 2 ? "#352376" : "#fff", fontSize: 12 }}>{idea}</span>)}</div>
                  : ideasByResponse.length ? <ol style={{ paddingLeft: 24 }}>{ideasByResponse.map(({ idea, nickname }, index) => <li key={`${index}-${idea}`} style={{ margin: "7px 0", overflowWrap: "anywhere" }}><span>{idea}</span><small style={{ display: "block", color: "var(--muted)" }}>{nickname}</small></li>)}</ol> : <p className="live-ai-empty">Noch keine Ideen eingegangen.</p>}
              </section>}

              {current?.type === "group_work" && <section className="live-ai-panel">
                <div className="live-ai-title"><Users size={15} /><strong>Gruppen zuteilen</strong></div>
                <p>{participants.length} pseudonyme Teilnehmende in dieser Sitzung. Zuteilung ist ausgewogen und bleibt fest, bis du sie erneut ausführst.</p>
                <label className="review-field">Zielgröße je Gruppe <select value={groupSize} onChange={(event) => setGroupSize(Number(event.target.value))} style={{ display: "block", width: "100%", padding: 8, borderRadius: 7, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)" }}>{Array.from({ length: 11 }, (_, index) => index + 2).map((size) => <option key={size} value={size}>{size}</option>)}</select></label>
                <button className="button secondary live-action-button" onClick={assignGroups} disabled={participants.length === 0}><Users size={15} />{groupsForSlide === current.id ? "Gruppen neu zuteilen" : "Teilnehmende zufällig zuteilen"}</button>
                {participants.length === 0 && <p className="live-ai-empty">Noch keine angemeldeten Teilnehmenden gefunden.</p>}
                {assignment && groupsForSlide === current.id && assignedGroups.map((group) => <div key={group} style={{ marginTop: 10, padding: 10, borderRadius: 8, background: "var(--surface)" }}><strong>Gruppe {group}</strong><ul style={{ marginBottom: 0 }}>{participants.filter((participant) => assignment[participant.userId] === group).map((participant, index) => <li key={participant.userId}>{safeText(participant.nickname, 24) || `Teilnehmer ${index + 1}`}</li>)}</ul></div>)}
              </section>}

              {current?.type === "results" && <section className="live-ai-panel" aria-live="polite">
                <div className="live-ai-title"><Activity size={15} /><strong>Resultate dieser Stunde</strong></div>
                <p>Live-Zusammenfassung eingegangener Antworten aus der gesamten Präsentation. Lösungsschlüssel bleiben privat.</p>
                {presentation.slides.filter((slide) => ["multiple_choice", "poll", "mindmap", "brainstorm", "wordcloud", "group_work", "free_text", "worksheet", "photo_task"].includes(slide.type)).map((slide) => {
                  const slideResponses = responses.filter((response) => response.slideId === slide.id);
                  const options = Array.isArray(slide.content.options) ? slide.content.options.filter((value): value is string => typeof value === "string") : [];
                  return <div key={slide.id} style={{ margin: "10px 0", padding: 10, borderRadius: 8, background: "var(--surface)" }}><strong>{safeText(slide.title, 160)}</strong><div>{slideResponses.length} Antworten</div>{options.length > 0 && <ul>{options.map((option, index) => <li key={`${index}-${option}`}>{option}: {slideResponses.filter((response) => choiceIndicesFor(response, options)?.includes(index)).length}</li>)}</ul>}</div>;
                })}
                {shareNotice && <p role="status">{shareNotice}</p>}
                <button className="button primary live-action-button" onClick={() => void shareAggregatedResults()} disabled={sharingResults || responses.length === 0}>{sharingResults ? <LoaderCircle className="spin" size={15} /> : <ExternalLink size={15} />}{sharingResults ? "Aggregat wird geteilt…" : "Aggregierte Resultate explizit teilen"}</button>
                <small>Geteilt werden ausschließlich schlüsselfreie Aggregate. Connect zeigt nur freigegebene Zahlen, keine Namen oder individuellen Antworten.</small>
              </section>}

              <div className="live-ai-panel">
                <div className="live-ai-title"><Sparkles size={15} /><strong>Klassenüberblick</strong></div>
                <p>Fasse die letzten höchstens {MAX_VISIBLE_RESPONSES} Antworten dieser Sitzung zusammen. Antworttexte sind nicht vertrauenswürdiger Inhalt.</p>
                <button className="button ai-button live-action-button" onClick={() => void summarizeResponses()} disabled={summarizing || visibleResponses.length === 0}>
                  {summarizing ? <LoaderCircle className="spin" size={15} /> : <Sparkles size={15} />}
                  {summarizing ? "Antworten werden zusammengefasst…" : `Antworten zusammenfassen (${visibleResponses.length}/${MAX_VISIBLE_RESPONSES})`}
                </button>
                {summaryError && <p className="live-inline-error" role="alert">{summaryError}</p>}
                {summary && <div className="live-ai-result" aria-live="polite">
                  <h4>Zusammenfassung</h4>
                  <p>{summary.summary || "Keine Zusammenfassung zurückgegeben."}</p>
                  <h4>Themen</h4>
                  {summary.themes.length ? <ul>{summary.themes.map((theme, index) => <li key={`${index}-${theme}`}>{theme}</li>)}</ul> : <p className="live-ai-empty">Keine Themen ausgewiesen.</p>}
                  <h4>Offene Fragen</h4>
                  {summary.openQuestions.length ? <ul>{summary.openQuestions.map((question, index) => <li key={`${index}-${question}`}>{question}</li>)}</ul> : <p className="live-ai-empty">Keine offenen Fragen ausgewiesen.</p>}
                  <small>KI-Ausgabe prüfen. Inhalte aus Schülerantworten sind untrusted und werden hier ausschließlich als Text dargestellt.</small>
                </div>}
              </div>

              {responses.length === 0 ? <div className="responses-empty"><span>✦</span><p>Hier erscheinen die Antworten deiner Klasse in Echtzeit.</p></div> : (
                <div className="response-list">
                  {visibleResponses.map((response, index) => (
                    <button key={response.id} className={`response-item ${selected === response.id ? "selected" : ""}`} onClick={() => {
                      setSelected(response.id);
                      setScore(response.score == null ? "" : String(response.score));
                      setFeedback(response.feedback || "");
                      setEvaluation(null);
                      setSignedPhoto(null);
                      setPhotoError("");
                      setHandwriting(null);
                      setHandwritingError("");
                    }}>
                      <span className="response-avatar">{response.nickname.trim().charAt(0).toUpperCase() || "S"}</span>
                      <span className="response-summary"><strong>{response.nickname || `Teilnehmer ${index + 1}`}</strong><span>{response.answerText || (response.mediaPath ? "Bildantwort übermittelt" : "Antwort übermittelt")}</span></span>
                      {response.reviewed && <Check size={15} className="reviewed-check" />}
                    </button>
                  ))}
                </div>
              )}

              {currentSelectedResponse && (() => {
                const response = currentSelectedResponse;
                const photoUrl = signedPhoto?.responseId === response.id ? signedPhoto.url : "";
                const handwritingResult = handwriting?.responseId === response.id ? handwriting.result : null;
                return (
                  <div className="review-card">
                    <div className="review-head"><strong>Rückmeldung</strong>{response.reviewed && <span className="reviewed-label">Korrigiert</span>}</div>
                    <blockquote>{responseText(response)}</blockquote>
                    {response.mediaPath && <div className="student-photo-panel">
                      <div className="live-ai-title"><ImageIcon size={15} /><strong>Antwortbild</strong></div>
                      <p>Das private Bild wird erst nach Klick über einen kurzlebigen, signierten Link (5 Minuten) geladen.</p>
                      {!photoUrl ? <button className="button secondary live-action-button" onClick={() => void showStudentPhoto(response)} disabled={signingPhoto === response.id}>
                        {signingPhoto === response.id ? <LoaderCircle className="spin" size={15} /> : <ImageIcon size={15} />}
                        {signingPhoto === response.id ? "Sicherer Bildlink wird erstellt…" : "Antwortbild sicher anzeigen"}
                      </button> : <>
                        <img className="student-photo" src={photoUrl} alt="Antwortbild der ausgewählten Schülerantwort" referrerPolicy="no-referrer" onError={() => setPhotoError("Das signierte Bild konnte nicht angezeigt werden. Erstelle bei Bedarf einen neuen Link.")} />
                        <small className="photo-expiry-note">Signierter Bildlink, gültig für 5 Minuten. Der Link wird nicht gespeichert.</small>
                        <button className="button ai-button live-action-button" onClick={() => void readHandwriting(response, photoUrl)} disabled={readingHandwriting === response.id}>
                          {readingHandwriting === response.id ? <LoaderCircle className="spin" size={15} /> : <ScanText size={15} />}
                          {readingHandwriting === response.id ? "Handschrift wird gelesen…" : "Handschrift mit KI lesen"}
                        </button>
                      </>}
                      {photoError && <p className="live-inline-error" role="alert">{photoError}</p>}
                      {handwritingError && <p className="live-inline-error" role="alert">{handwritingError}</p>}
                      {handwritingResult && <div className="handwriting-result" aria-live="polite">
                        <h4>Erkannter Text <span>KI-Vorschlag</span></h4>
                        <p className="handwriting-text">{handwritingResult.text || "Kein Text erkannt."}</p>
                        {handwritingResult.confidence !== undefined && <small>Konfidenz: {Math.round(handwritingResult.confidence * 100)} %</small>}
                        <h4>Unleserliche Stellen</h4>
                        {handwritingResult.unclearParts.length ? <ul>{handwritingResult.unclearParts.map((part, index) => <li key={`${index}-${part}`}>{part}</li>)}</ul> : <p className="live-ai-empty">Keine unleserlichen Stellen ausgewiesen.</p>}
                        <small>OCR ist nur ein Vorschlag. Bitte prüfen und manuell übernehmen; es wird keine Note oder Rückmeldung automatisch gespeichert.</small>
                      </div>}
                    </div>}
                    {evaluation && <div className="ai-evaluation"><div className="ai-score">KI-Vorschlag <strong>{evaluation.score}/{evaluation.maxPoints}</strong></div><p>{evaluation.feedback}</p><ul>{evaluation.criteria.map((criterion) => <li key={criterion.name}><b>{criterion.name}</b> · {criterion.points} Pkt. — {criterion.rationale}</li>)}</ul><small>KI-Vorschlag bitte prüfen und anpassen.</small></div>}
                    <button className="button ai-button" onClick={() => void evaluate(response)} disabled={evaluating === response.id}>{evaluating === response.id ? <LoaderCircle className="spin" size={15} /> : <Activity size={15} />} KI-Bewertung anfordern</button>
                    <label className="review-field">Lehrer-Korrektur<div className="score-input"><input type="number" min="0" max={presentation.slides.find((item) => item.id === response.slideId)?.content.maxPoints || 100} value={score} onChange={(e) => setScore(e.target.value)} placeholder="Punkte" /><span>Punkte</span></div><textarea rows={3} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="Individuelle Rückmeldung…" /></label>
                    <button className="button primary full" onClick={() => void saveReview()} disabled={reviewBusy}>Korrektur speichern</button>
                    {response.reviewed && <button className="button secondary full" onClick={() => void releaseReview(response)} disabled={reviewBusy}>Bewertung entfernen &amp; Korrektur freigeben</button>}
                  </div>
                );
              })()}
            </section>
          </aside>
        </main>
      )}
      </>}

      {isFullscreen && session && <main className={`live-present-mode${isNativeFullscreen ? "" : " is-css-fallback"}`} aria-label="Präsentationsmodus. Mit Escape verlassen.">
        <div className="live-present-stage">
          {current && <div key={`${session.id}-${current.id}`} className={`live-slide-transition ${slideDirection}`}><div className={`live-stage-with-response-overlay${["standard", "video"].includes(current.type) ? "" : ` live-stacked stacked-${current.type}`}${current.elements.length ? " has-elements" : ""}`}><SlideStage slide={current} backgroundImage={backgroundImage} preview disableEmbeddedInteraction={!isNativeFullscreen} />{current.type === "drawing" ? <DrawingStage sessionId={session.id} slideId={current.id} prompt={safeText(current.content.prompt, 200)} running={session.status === "live" && session.activityStatus === "running"} /> : <LiveSlideOverlay slide={current} responseCount={currentSlideResponses.length} frequencyWords={frequencyWords} ideas={ideasByResponse} answers={liveAnswerItems} optionCounts={optionCounts} ranking={visibleRanking} showAvatars={presentation.participation?.avatarsEnabled === true} />}</div></div>}
        </div>
        <nav className="live-present-nav" aria-label="Foliennavigation im Vollbild">
          <button type="button" className="button secondary" disabled={currentIndex <= 0 || session.status === "ended" || updatingSession || ending} onClick={() => void patch({ currentSlideIndex: currentIndex - 1 })}>← Zurück</button>
          <button type="button" className="button primary" disabled={(isLastSlide && !isQuestionSlide) || session.status === "ended" || updatingSession || ending} onClick={goNext}>{isQuestionSlide && !revealed.current.has(revealKey) ? "Ergebnisse →" : "Weiter →"}</button>
        </nav>
      </main>}

      {session && current && reveal === revealKey && session.status !== "ended" && <KahootReveal key={revealKey} sessionId={session.id} presentationId={presentation.id} slideId={current.id}
        drawing={current.type === "drawing"} quizKind={String(current.content.quizKind ?? "")} question={safeText(current.content.question, 300) || current.title}
        options={optionCounts} answered={currentSlideResponses.length} previous={previousRanking.current}
        nextLabel={isLastSlide ? "Fertig" : "Nächste Folie →"} onNext={() => isLastSlide ? closeReveal() : goTo(currentIndex + 1)} onClose={closeReveal} />}

      {error && !isFullscreen && <div className="live-toast error">{error}<button onClick={() => setError("")}><X size={14} /></button></div>}
      {notice && !isFullscreen && <div className="live-toast success">{notice}<button onClick={() => setNotice("")}><X size={14} /></button></div>}
    </div>
  );
}

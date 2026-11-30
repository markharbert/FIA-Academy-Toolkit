import type { LessonTranscriptCue } from "../shared/schema";

export const TOOLKIT_CAPTION_SUFFIX = " · Toolkit";

export function captionLanguage(value: string | null | undefined) {
  const input = value?.trim().replace(/_/g, "-") || "und";
  // Transcription providers sometimes return names rather than ISO codes.
  const aliases: Record<string, string> = { english: "en", spanish: "es", french: "fr", german: "de", portuguese: "pt", italian: "it", dutch: "nl", japanese: "ja", chinese: "zh", korean: "ko", arabic: "ar", hindi: "hi", russian: "ru" };
  const candidate = aliases[input.toLowerCase()] || input;
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/i.test(candidate)) throw new Error("Save a valid caption language code, such as en or es.");
  let code: string;
  // Vimeo's en-x-autogen is valid BCP 47 but describes provenance, not a
  // different spoken language. Drop extensions only in the Bunny copy.
  try { code = new Intl.Locale(Intl.getCanonicalLocales(candidate)[0]).baseName; }
  catch { throw new Error("Save a valid caption language code, such as en or es."); }
  const name = code === "und" ? "Unknown language" : new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code;
  return { code, label: `${name}${TOOLKIT_CAPTION_SUFFIX}` };
}

function timestamp(ms: number) {
  return `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
}

export function transcriptWebVtt(cues: LessonTranscriptCue[], durationSeconds: number) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error("Bunny has not supplied a valid video duration.");
  const duration = Math.floor(durationSeconds * 1000);
  const sorted = cues.filter(c => Number.isFinite(c.startSeconds) && c.startSeconds >= 0 && typeof c.text === "string" && c.text.trim())
    .map(c => ({ ...c, start: Math.round(c.startSeconds * 1000) }))
    .filter(c => c.start < duration).sort((a, b) => a.start - b.start);
  const grouped: typeof sorted = [];
  for (const cue of sorted) {
    const previous = grouped.at(-1);
    if (previous?.start === cue.start) previous.text += ` ${cue.text}`;
    else grouped.push({ ...cue });
  }
  const blocks = grouped.map((cue, index) => {
    const explicitEnd = cue.endSeconds;
    const next = grouped[index + 1]?.start ?? duration;
    const end = Math.min(next, duration, Number.isFinite(explicitEnd) && explicitEnd! > cue.startSeconds ? Math.round(explicitEnd! * 1000) : next);
    const text = cue.text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return end > cue.start ? `${index + 1}\n${timestamp(cue.start)} --> ${timestamp(end)}\n${text}` : "";
  }).filter(Boolean);
  if (!blocks.length) throw new Error("No usable saved transcript timestamps. Save a timestamped transcript first.");
  return `WEBVTT\n\n${blocks.join("\n\n")}\n`;
}

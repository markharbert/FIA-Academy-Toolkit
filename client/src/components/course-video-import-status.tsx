import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";

type VideoImport = {
  lessonId: string; title: string; status: string; progress?: number;
  error?: string; bunnyUrl?: string;
  transcriptStatus?: string; transcriptError?: string;
};
type Summary = { configured: boolean; lessons: VideoImport[] };
const active = new Set(["pending", "requested", "processing"]);

export function CourseVideoImportStatus({ courseId, lessonId, onApplied, onBusyChange }: {
  courseId: string; lessonId?: string;
  onApplied?: () => void | Promise<void>; onBusyChange?: (busy: boolean) => void;
}) {
  const endpoint = `/api/admin/courses/${courseId}/bunny-migration`;
  const client = useQueryClient();
  const [error, setError] = useState("");
  const [retrying, setRetrying] = useState(false);
  const callbacks = useRef({ onApplied, onBusyChange });
  callbacks.current = { onApplied, onBusyChange };
  const applied = useRef("");
  const query = useQuery<Summary>({
    queryKey: [endpoint],
    queryFn: async () => {
      const res = await fetch(endpoint, { credentials: "include" });
      if (!res.ok) throw new Error("Could not check Bunny video imports. Refresh to try again.");
      const data = await res.json();
      if (!Array.isArray(data.lessons)) throw new Error("The video import status response was invalid. Refresh to try again.");
      return data;
    },
    refetchInterval: q => q.state.data?.lessons.some(l => active.has(l.status) || ["pending", "processing"].includes(l.transcriptStatus || "")) ? 5000 : false,
  });
  const rows = (query.data?.lessons || []).filter(l => !lessonId || l.lessonId === lessonId);
  const jobs = rows.filter(l => !["not_vimeo", "unmigrated"].includes(l.status));
  const busy = jobs.some(l => active.has(l.status));
  const failed = jobs.filter(l => ["failed", "conflict"].includes(l.status));
  const ready = jobs.filter(l => l.status === "completed").length;
  const transcriptsPending = jobs.filter(l => l.status === "completed" && ["pending", "processing"].includes(l.transcriptStatus || ""));
  const transcriptsFailed = jobs.filter(l => l.transcriptStatus === "failed");
  const readySignature = lessonId && jobs[0]?.status === "completed" ? `${lessonId}:${jobs[0].bunnyUrl}:${jobs[0].transcriptStatus || ""}` : "";
  useEffect(() => {
    callbacks.current.onBusyChange?.(busy);
    return () => callbacks.current.onBusyChange?.(false);
  }, [busy, lessonId]);
  useEffect(() => {
    if (!readySignature || applied.current === readySignature) return;
    applied.current = readySignature;
    void callbacks.current.onApplied?.();
  }, [readySignature]);

  async function retry(id: string, transcript = false) {
    setError(""); setRetrying(true);
    try {
      const res = await fetch(`${endpoint}/${id}/${transcript ? "retry-transcript" : "retry"}`, { method: "POST", credentials: "include" });
      if (!res.ok) throw new Error((await res.json()).message || "Could not retry this video.");
      client.setQueryData([endpoint], await res.json());
    } catch (e) { setError(e instanceof Error ? e.message : "Could not retry this video."); }
    finally { setRetrying(false); }
  }
  if (query.isError) return <p role="alert" className="text-sm text-destructive">{query.error.message}</p>;
  if (jobs.length && !query.data?.configured) return <p role="alert" className="text-sm text-destructive">Bunny is not configured. Restore the Bunny connection before these video imports can finish.</p>;
  // Completed lessons have no migration section, switches, or restore buttons.
  if (!jobs.length || (lessonId && !busy && !failed.length && !transcriptsPending.length && !transcriptsFailed.length)) return null;
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm" aria-label="Bunny video import status">
      <p className="font-medium">{busy
        ? lessonId ? `Importing video to Bunny${jobs[0]?.progress ? ` · ${jobs[0].progress}%` : "…"}`
          : `Preparing Bunny videos · ${ready} of ${jobs.length} ready`
        : failed.length ? "Some videos could not be imported"
          : transcriptsPending.length ? "Preparing video transcripts"
            : transcriptsFailed.length ? "A video transcript needs attention" : `All ${ready} videos are ready in Bunny`}</p>
      {busy && <p className="text-xs text-muted-foreground">Videos are copied and processed automatically. Processing can take longer for large videos. Failed imports need attention before publishing.</p>}
      {jobs.filter(job => active.has(job.status) && job.error).map(job => (
        <p key={job.lessonId} role="status" className="text-xs text-amber-800 dark:text-amber-300">{job.title}: {job.error}</p>
      ))}
      {failed.map(job => (
        <div key={job.lessonId} className="flex items-center justify-between gap-3">
          <p className="text-xs text-destructive">{job.title}: {job.error || "The video could not be imported."}</p>
          <Button type="button" size="sm" variant="outline" disabled={retrying} onClick={() => void retry(job.lessonId)}>Retry video</Button>
        </div>
      ))}
      {transcriptsPending.map(job => <p key={`transcript-${job.lessonId}`} className="text-xs text-muted-foreground">
        {job.title}: {job.transcriptStatus === "processing" ? "Importing Vimeo captions or generating a transcript from the video…" : "Transcript queued…"}
        {job.transcriptError ? ` ${job.transcriptError}` : ""}
      </p>)}
      {transcriptsFailed.map(job => <div key={`transcript-${job.lessonId}`} className="flex items-center justify-between gap-3">
        <p role="alert" className="text-xs text-destructive">{job.title}: {job.transcriptError || "The transcript could not be prepared."}</p>
        <Button type="button" size="sm" variant="outline" disabled={retrying} onClick={() => void retry(job.lessonId, true)}>Retry transcript</Button>
      </div>)}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

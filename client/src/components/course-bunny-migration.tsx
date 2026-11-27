import { useEffect, useMemo, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Check, Circle, Clock3, Loader2, RefreshCw, RotateCcw, Video } from "lucide-react";
import { Button } from "@/components/ui/button";

type MigrationStatus =
  | "unmigrated" | "not_vimeo" | "pending" | "requested" | "processing"
  | "completed" | "failed" | "conflict" | "restored";

type MigrationLesson = {
  lessonId: string;
  title: string;
  videoUrl: string | null;
  status: MigrationStatus;
  sourceUrl?: string;
  bunnyUrl?: string;
  error?: string;
  progress?: number;
};

type MigrationSummary = { configured: boolean; lessons: MigrationLesson[] };
type Props = {
  courseId: string;
  disabled?: boolean;
  onApplied?: () => void;
  onBusyChange?: (busy: boolean) => void;
};

const activeStatuses = new Set<MigrationStatus>(["pending", "requested", "processing"]);
const labels: Record<MigrationStatus, string> = {
  unmigrated: "Ready to migrate",
  not_vimeo: "Not a Vimeo lesson",
  pending: "Queued",
  requested: "Preparing",
  processing: "Copying to Bunny",
  completed: "Bunny link applied",
  failed: "Migration failed",
  conflict: "Needs review",
  restored: "Vimeo link restored",
};

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "include", ...init });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof payload?.message === "string" ? payload.message : response.statusText || "Request failed.");
  }
  return payload as T;
}

export function CourseBunnyMigration({ courseId, disabled = false, onApplied, onBusyChange }: Props) {
  const queryClient = useQueryClient();
  const endpoint = `/api/admin/courses/${encodeURIComponent(courseId)}/bunny-migration`;
  const key = [endpoint];
  const advanceLock = useRef(false);
  const latestApplied = useRef("");
  const summaryQuery = useQuery<MigrationSummary>({
    queryKey: key,
    queryFn: () => request<MigrationSummary>(endpoint),
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const summary = summaryQuery.data;
  const lessons = summary?.lessons ?? [];
  const hasActiveJobs = lessons.some((lesson) => activeStatuses.has(lesson.status));
  useEffect(() => {
    onBusyChange?.(hasActiveJobs);
  }, [hasActiveJobs, onBusyChange]);

  const applySummary = (next: MigrationSummary) => {
    queryClient.setQueryData(key, next);
    const appliedSignature = next.lessons
      .filter((lesson) => lesson.status === "completed" || lesson.status === "restored")
      .map((lesson) => `${lesson.lessonId}:${lesson.status}:${lesson.videoUrl ?? ""}`)
      .join("|");
    if (appliedSignature && appliedSignature !== latestApplied.current) {
      latestApplied.current = appliedSignature;
      onApplied?.();
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/courses", courseId, "structure"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/training/lessons"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/training/courses"] });
    }
  };

  const startMutation = useMutation({
    mutationFn: (lessonId?: string) => request<MigrationSummary>(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(lessonId ? { lessonId } : {}),
    }),
    onSuccess: applySummary,
  });
  const advanceMutation = useMutation({
    mutationFn: () => request<MigrationSummary>(`${endpoint}/advance`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
    onSuccess: applySummary,
    onSettled: () => { advanceLock.current = false; },
  });
  const retryMutation = useMutation({
    mutationFn: (lessonId: string) => request<MigrationSummary>(`${endpoint}/${encodeURIComponent(lessonId)}/retry`, {
      method: "POST",
    }),
    onSuccess: applySummary,
  });
  const restoreMutation = useMutation({
    mutationFn: (lessonId: string) => request<MigrationSummary>(`${endpoint}/${encodeURIComponent(lessonId)}/restore`, {
      method: "POST",
    }),
    onSuccess: applySummary,
  });

  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => {
      if (advanceLock.current || advanceMutation.isPending) return;
      advanceLock.current = true;
      advanceMutation.mutate();
    }, 8000);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs, advanceMutation.isPending]);

  const eligibleCount = useMemo(
    () => lessons.filter((lesson) => lesson.status === "unmigrated" || lesson.status === "restored").length,
    [lessons],
  );
  const running = startMutation.isPending || advanceMutation.isPending
    || retryMutation.isPending || restoreMutation.isPending;
  const error = startMutation.error || advanceMutation.error || retryMutation.error
    || restoreMutation.error || summaryQuery.error;

  return (
    <section className="rounded-xl border bg-card p-4 shadow-sm sm:p-5" aria-labelledby="bunny-migration-title">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex gap-3">
          <div className="mt-0.5 rounded-lg bg-primary/10 p-2 text-primary"><Video className="h-5 w-5" /></div>
          <div>
            <h2 id="bunny-migration-title" className="font-semibold">Move course videos to Bunny</h2>
            <p className="mt-1 max-w-2xl text-sm leading-5 text-muted-foreground">
              Vimeo originals stay untouched. Lesson content and member progress are preserved. Bunny processing continues on the server; keep this editor open, or reopen it later, to finish applying links.
            </p>
          </div>
        </div>
        <Button
          type="button"
          className="shrink-0"
          disabled={disabled || !summary?.configured || eligibleCount === 0 || hasActiveJobs || running}
          onClick={() => startMutation.mutate(undefined)}
        >
          {running && startMutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Video className="mr-2 h-4 w-4" />}
          Migrate all Vimeo lessons
        </Button>
      </div>

      {disabled && (
        <p className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Save the current lesson edits before starting a migration.
        </p>
      )}
      {summaryQuery.isLoading ? (
        <div className="mt-5 space-y-2" aria-label="Loading migration status">
          <div className="h-10 animate-pulse rounded-lg bg-muted" />
          <div className="h-10 animate-pulse rounded-lg bg-muted" />
        </div>
      ) : summaryQuery.isError ? (
        <div role="alert" className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="flex items-center gap-2 font-medium text-destructive"><AlertCircle className="h-4 w-4" />Couldn’t load migration status</p>
          <p className="mt-1 text-muted-foreground">{summaryQuery.error.message}</p>
          <Button type="button" size="sm" variant="outline" className="mt-3" onClick={() => void summaryQuery.refetch()}>Try again</Button>
        </div>
      ) : summary && !summary.configured ? (
        <p className="mt-4 rounded-lg border border-amber-300/70 bg-amber-50 px-3 py-2 text-sm text-amber-950">
          Bunny Stream is not configured for this workspace. Migration remains paused; existing lessons are unchanged.
        </p>
      ) : (
        <div className="mt-5">
          <div className="mb-2 flex items-center justify-between gap-3 border-b pb-2 text-xs text-muted-foreground">
            <span>{lessons.length} course {lessons.length === 1 ? "lesson" : "lessons"}</span>
            {hasActiveJobs && <span className="inline-flex items-center gap-1.5 text-primary"><Loader2 className="h-3.5 w-3.5 animate-spin" />Manager is advancing migration jobs</span>}
          </div>
          {lessons.length === 0 ? (
            <div className="rounded-lg border border-dashed bg-muted/20 px-4 py-5 text-center text-sm text-muted-foreground">
              No lesson videos are available to migrate.
            </div>
          ) : (
            <ul className="divide-y">
              {lessons.map((lesson) => {
                const isBusy = running && (
                  retryMutation.variables === lesson.lessonId || restoreMutation.variables === lesson.lessonId
                );
                return (
                  <li key={lesson.lessonId} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        {lesson.status === "completed" || lesson.status === "restored"
                          ? <Check className="h-4 w-4 shrink-0 text-emerald-700" />
                          : activeStatuses.has(lesson.status)
                            ? <Clock3 className="h-4 w-4 shrink-0 text-primary" />
                            : <Circle className="h-4 w-4 shrink-0 text-muted-foreground" />}
                        <p className="truncate text-sm font-medium">{lesson.title}</p>
                        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">{labels[lesson.status]}</span>
                      </div>
                      {activeStatuses.has(lesson.status) && (
                        <div className="ml-6 mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
                          <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(4, Math.min(100, lesson.progress ?? 8))}%` }} />
                        </div>
                      )}
                      {lesson.error && <p className="ml-6 mt-1 text-xs text-destructive">{lesson.error}</p>}
                      {lesson.status === "conflict" && <p className="ml-6 mt-1 text-xs text-muted-foreground">The lesson link changed since this migration began. Review before retrying.</p>}
                    </div>
                    <div className="flex shrink-0 gap-2 pl-6 sm:pl-0">
                      {(lesson.status === "unmigrated" || lesson.status === "restored") && (
                        <Button type="button" size="sm" variant="outline" disabled={disabled || running}
                          onClick={() => startMutation.mutate(lesson.lessonId)}>
                          {lesson.status === "restored" ? "Migrate again" : "Migrate this lesson"}
                        </Button>
                      )}
                      {(lesson.status === "failed" || lesson.status === "conflict") && (
                        <Button type="button" size="sm" variant="outline" disabled={running || disabled}
                          onClick={() => retryMutation.mutate(lesson.lessonId)}>
                          {isBusy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
                          Retry safely
                        </Button>
                      )}
                      {lesson.status === "completed" && (
                        <Button type="button" size="sm" variant="outline" disabled={running || disabled}
                          onClick={() => restoreMutation.mutate(lesson.lessonId)}>
                          {isBusy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="mr-1.5 h-3.5 w-3.5" />}
                          Restore Vimeo
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {error && !(summaryQuery.isError) && (
        <p role="alert" className="mt-3 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {error instanceof Error ? error.message : "The migration request failed. Try again."}
        </p>
      )}
      {hasActiveJobs && <p className="mt-3 text-xs text-muted-foreground">Jobs are durable. The manager advances one bounded step about every 8 seconds while this page is open.</p>}
    </section>
  );
}

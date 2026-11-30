import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import type { CfImportJobSummary } from "@shared/cf-import-jobs";

export function CfImportJobs() {
  const queryClient = useQueryClient();
  const [retrying, setRetrying] = useState<string | null>(null);
  const [error, setError] = useState("");
  const jobs = useQuery<{ jobs: CfImportJobSummary[] }>({
    queryKey: ["/api/admin/cf/import/jobs"],
    refetchInterval: 4000,
    queryFn: async () => {
      const response = await fetch("/api/admin/cf/import/jobs", { credentials: "include" });
      if (!response.ok) throw new Error("Could not load saved import progress.");
      return response.json();
    },
  });
  const retry = async (id: string, cfId?: string) => {
    setRetrying(id);
    setError("");
    try {
      const response = await fetch(`/api/admin/cf/import/jobs/${id}/retry`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cfId ? { lessonIds: [cfId] } : {}),
      });
      if (!response.ok) throw new Error("Could not retry this import. Your saved progress is unchanged.");
      await queryClient.invalidateQueries({ queryKey: ["/api/admin/cf/import/jobs"] });
    } catch (error) { setError(error instanceof Error ? error.message : "Retry failed."); }
    finally { setRetrying(null); }
  };
  const progressError = jobs.isError
    ? <p role="alert" className="text-sm text-destructive">Saved import progress could not be loaded. Retrying automatically; do not start the same import again.</p>
    : null;
  if (!jobs.data?.jobs.length) return progressError;
  return (
    <section aria-label="Saved Vault imports" className="space-y-3 border-t pt-4">
      <h3 className="text-sm font-semibold">Saved Vault imports</h3>
      {progressError}
      <p className="text-xs text-muted-foreground">Imports continue independently of this page. After a server interruption, unfinished lessons resume automatically when the server is running. Successful lessons are not repeated.</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {jobs.data.jobs.map(job => {
        const active = job.status === "queued" || job.status === "running";
        const finished = job.succeeded + job.failed;
        return (
          <details key={job.id} className="rounded-md border p-3" open={active || undefined}>
            <summary className="cursor-pointer text-sm font-medium">
              {job.sourceTitle} — {active ? "Importing" : job.failed ? "Finished with failures" : "Complete"}
              <span className="block text-xs text-muted-foreground mt-1" role="status">
                {finished} / {job.total} processed · {job.succeeded} saved · {job.failed} failed
              </span>
            </summary>
            <progress aria-label={`Import progress for ${job.sourceTitle}`} value={finished} max={job.total} className="my-3 w-full accent-violet-600" />
            {!active && job.failed > 0 && <Button size="sm" variant="outline" disabled={retrying !== null} onClick={() => retry(job.id)}>Retry failed lessons</Button>}
            <ul className="mt-3 space-y-2 max-h-72 overflow-y-auto text-xs">
              {job.items.map(item => (
                <li key={item.cfId} className="border-b pb-2">
                  <span className="font-medium">{item.title}</span>
                  <span className="ml-2 text-muted-foreground">
                    {item.state === "succeeded" ? "Saved" : item.state}
                    {item.recoveryStatus && ` · ${item.recoveryStatus}`}
                    {item.attempts > 0 && ` · attempts: ${item.attempts}`}
                  </span>
                  {item.error && <p className="text-destructive mt-1">{item.error}</p>}
                  {item.state === "failed" && !active && <Button size="sm" variant="ghost" disabled={retrying !== null} onClick={() => retry(job.id, item.cfId)}>Retry lesson</Button>}
                </li>
              ))}
            </ul>
            {!active && job.succeeded > 0 && <a className="block text-xs underline mt-3" href="/admin/training-library">Review imported Vault replays</a>}
          </details>
        );
      })}
    </section>
  );
}

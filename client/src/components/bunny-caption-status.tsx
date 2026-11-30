import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";

export function BunnyCaptionStatus({ endpoint }: { endpoint: string }) {
  async function request(method = "GET") {
    const response = await fetch(endpoint, { method, credentials: "include" });
    const body = await response.json();
    if (!response.ok) throw new Error(body.message || "Could not check Bunny subtitles.");
    return body as { status: string; message?: string };
  }
  const query = useQuery({
    queryKey: [endpoint],
    queryFn: () => request(),
    refetchInterval: 10_000,
  });
  const sync = useMutation({
    mutationFn: (method: "POST" | "DELETE") => request(method),
    onSuccess: () => { void query.refetch(); },
  });
  if (query.data?.status === "unavailable") return null;
  const error = sync.error || query.error;
  return <div className="space-y-2 rounded-md border p-3 text-sm" aria-label="Bunny subtitles">
    <p className="font-medium">Bunny player subtitles</p>
    <p className="text-muted-foreground">Saved timestamps sync automatically. Members can turn subtitles on or off using the player’s CC menu. Replacing or removing the transcript updates its subtitles too.</p>
    <p role={error || query.data?.status === "failed" ? "alert" : "status"}>
      {error ? error.message : query.data?.message || ({
        synced: "Subtitles synced to Bunny.",
        removed: "No Toolkit subtitles on this video.",
        pending: "Subtitle sync pending.",
      }[query.data?.status || "pending"])}
    </p>
    <p className="text-xs text-muted-foreground">Removing player subtitles keeps the saved transcript and chapters. Use Sync to restore them. Subtitle changes apply everywhere this Bunny video is used.</p>
    <Button type="button" size="sm" variant="outline" disabled={sync.isPending} onClick={() => sync.mutate("POST")}>
      {sync.isPending ? "Syncing subtitles…" : "Sync saved subtitles"}
    </Button>
    {query.data?.status === "synced" && <Button type="button" size="sm" variant="ghost" disabled={sync.isPending} onClick={() => sync.mutate("DELETE")}>
      Remove player subtitles
    </Button>}
  </div>;
}

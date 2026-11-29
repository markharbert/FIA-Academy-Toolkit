import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";

type ScanStatus = {
  counts: Record<string, number>;
  review: Array<{ id: string; title: string; status: string; error: string | null; bytesRead: string; byteSize: string | null }>;
  duplicates: Array<{ copies: number; videos: Array<{ id: string; title: string }> }>;
};
async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, { credentials: "include", ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || "The duplicate-check status could not be loaded.");
  return data;
}
export function BunnyDuplicateScan() {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [word, setWord] = useState("");
  const { toast } = useToast();
  const status = useQuery<ScanStatus>({
    queryKey: ["/api/admin/bunny/duplicate-checks"],
    queryFn: () => api("/api/admin/bunny/duplicate-checks"), enabled: open, refetchInterval: open ? 5000 : false,
  });
  const scan = useMutation({
    mutationFn: () => api<{ queued: number; total: number }>("/api/admin/bunny/duplicate-checks/scan", { confirmation: word.trim().toLowerCase() }),
    onSuccess: result => {
      setConfirming(false); void status.refetch();
      toast({ title: "Existing-video check queued", description: `${result.queued} original files queued from ${result.total} Bunny recordings. No videos will be deleted.` });
    },
    onError: (error: Error) => toast({ title: "Could not start the check", description: error.message, variant: "destructive" }),
  });
  const pause = useMutation({
    mutationFn: () => api("/api/admin/bunny/duplicate-checks/pause", {}),
    onSuccess: () => {
      void status.refetch();
      toast({ title: "Scan paused", description: "Queued files were stopped. An active download stops at its next checkpoint or within about 30 seconds. Saved checkpoints are kept." });
    },
    onError: (error: Error) => toast({ title: "Could not pause the scan", description: error.message, variant: "destructive" }),
  });
  const counts = status.data?.counts || {};
  const pending = (counts.queued || 0) + (counts.processing || 0);
  const unverified = (counts.unverified || 0) + (counts.unavailable || 0) + (counts.failed || 0);
  return <section className="mb-5 rounded-xl border bg-background p-4">
    <Button variant="ghost" className="h-auto p-0 font-semibold" aria-expanded={open} onClick={() => setOpen(value => !value)}>Bunny duplicate checks {open ? "−" : "+"}</Button>
    {open && <div className="mt-3 space-y-3 text-sm">
      <p className="text-muted-foreground">New file uploads are checked by their full contents, not their names. Check existing Bunny originals to recognize older recordings too. This does not remove existing duplicate copies.</p>
      {status.isLoading ? <p>Loading check status…</p> : status.isError ? <p role="alert" className="text-destructive">{status.error.message}</p> : <>
        <p><strong>{counts.verified || 0}</strong> fingerprinted · <strong>{pending}</strong> queued/scanning · <strong>{unverified}</strong> unverified</p>
        {!Object.keys(counts).length && <p>No Bunny recordings have been cataloged by this check yet. Start the existing-video scan below.</p>}
        {status.data?.review.map(video => <div key={video.id} className="rounded-md border p-2">
          <span className="font-medium">{video.title}</span> — {video.status === "processing" ? `scanning (${(Number(video.bytesRead) / 1024 ** 2).toFixed(0)} MiB read)` : video.error || video.status}
        </div>)}
        {!!status.data?.duplicates.length && <div className="rounded-md border border-amber-500 p-3">
          <p className="font-medium">Existing identical-file groups found. Nothing was deleted:</p>
          {status.data.duplicates.map((group, index) => <div key={index} className="mt-2"><strong>{group.copies} copies</strong><ul className="list-disc pl-5">{group.videos.map(video => <li key={video.id}>{video.title} <span className="text-xs text-muted-foreground">({video.id})</span></li>)}</ul></div>)}
        </div>}
      </>}
      <p className="text-muted-foreground">Missing originals, inaccessible files, and originals above the site's upload limit are reported for manual review—not assumed to be unique. Review lists show up to 200 records and 100 duplicate groups. Interrupted scans keep checkpoints where Bunny supports range downloads.</p>
      <Button size="sm" variant="outline" onClick={() => { scan.reset(); setWord(""); setConfirming(true); }} disabled={scan.isPending || pending > 0}>Scan existing Bunny videos</Button>
      {pending > 0 && <Button size="sm" variant="outline" disabled={pause.isPending} onClick={() => pause.mutate()}>Pause existing-video scan</Button>}
      <Button size="sm" variant="ghost" onClick={() => void status.refetch()}>Refresh status</Button>
    </div>}
    <AlertDialog open={confirming} onOpenChange={value => { if (!scan.isPending) setConfirming(value); }}>
      <AlertDialogContent>
        <AlertDialogHeader><AlertDialogTitle>Check existing Bunny video files?</AlertDialogTitle>
          <AlertDialogDescription>This reads retained originals to calculate file fingerprints. It uses Bunny bandwidth and may incur charges. It does not delete, move, or replace videos. Videos without a readable original will need manual review.</AlertDialogDescription>
        </AlertDialogHeader>
        <Label htmlFor="bunny-scan-confirmation">Type scan to start</Label>
        <Input id="bunny-scan-confirmation" value={word} onChange={event => setWord(event.target.value)} disabled={scan.isPending} autoComplete="off" />
        {scan.isError && <p role="alert" className="text-sm text-destructive">{scan.error.message}</p>}
        <AlertDialogFooter><AlertDialogCancel disabled={scan.isPending}>Cancel</AlertDialogCancel>
          <Button disabled={word.trim().toLowerCase() !== "scan" || scan.isPending} onClick={() => scan.mutate()}>{scan.isPending ? "Queuing…" : "Start existing-video scan"}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>;
}

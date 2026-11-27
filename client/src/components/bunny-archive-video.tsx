import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Archive, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";

export function BunnyArchiveVideo<T>({ replayId, videoUrl, beforeMove, onMoved }: {
  replayId: string;
  videoUrl: string;
  beforeMove: () => Promise<boolean>;
  onMoved: (replay: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const archive = useMutation({
    mutationFn: async () => {
      if (!await beforeMove()) throw new Error("Save your changes successfully before moving the video.");
      const response = await fetch(`/api/admin/training-replays/${replayId}/bunny-archive`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ videoUrl: target, confirmation: confirmation.trim().toLowerCase() }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.message || "The move could not be confirmed. Refresh and retry; the recording has not been permanently deleted.");
      return body as { replay: T };
    },
    onSuccess: ({ replay }) => {
      onMoved(replay);
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/bunny/videos"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/bunny/collections"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/training-replays"] });
      setOpen(false);
      toast({ title: "Moved to Deleted in Bunny", description: "The replay is now a draft. Upload or choose its replacement, then publish when ready." });
    },
    onError: (error: Error) => {
      setConfirmation("");
      toast({ title: "Could not finish the move", description: error.message, variant: "destructive" });
    },
  });
  return <>
    <Button type="button" variant="outline" size="sm" onClick={() => {
      archive.reset(); setTarget(videoUrl); setConfirmation(""); setOpen(true);
    }}><Archive className="mr-2 h-4 w-4" />Move video to Deleted</Button>
    <AlertDialog open={open} onOpenChange={next => { if (!archive.isPending) setOpen(next); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Move this video to Deleted in Bunny?</AlertDialogTitle>
          <AlertDialogDescription>
            The recording will be kept in Bunny’s Deleted collection, not permanently deleted.
            This replay becomes a draft with no video, thumbnail, duration, or current transcript and chapters,
            ready for a replacement. Its title, description, resources, comments, member progress, and transcript history stay.
            The old recording still uses Bunny storage and existing video links may still play.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-2">
          <Label htmlFor="bunny-archive-confirmation">Type move to confirm</Label>
          <Input id="bunny-archive-confirmation" autoComplete="off" value={confirmation} disabled={archive.isPending}
            onChange={event => setConfirmation(event.target.value)} placeholder="move" />
          {archive.isError && <p role="alert" className="text-sm text-destructive">{archive.error.message}</p>}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={archive.isPending}>Cancel</AlertDialogCancel>
          <Button disabled={confirmation.trim().toLowerCase() !== "move" || archive.isPending} onClick={() => archive.mutate()}>
            {archive.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Move to Deleted
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}

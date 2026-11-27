import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";

export type VaultDeleteTarget = { id: string; title: string };
type Result = { requestedCount: number; deletedCount: number; missingCount: number };

export function VaultBulkDeleteDialog({ targets, onClose, onDeleted }: {
  targets: VaultDeleteTarget[] | null; onClose: () => void; onDeleted: () => void;
}) {
  const [step, setStep] = useState<"review" | "confirm">("review");
  const [text, setText] = useState("");
  const { toast } = useToast();
  const deletion = useMutation({
    mutationFn: async (): Promise<Result> => {
      if (!targets?.length || text.trim().toLowerCase() !== "delete" || step !== "confirm") throw new Error("Review the selection and type delete first.");
      const response = await fetch("/api/admin/training-replays/bulk-delete", {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: targets.map(item => item.id), confirmation: text }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message || "Could not confirm deletion. Refresh the list before retrying.");
      return body;
    },
    onSuccess: result => {
      toast({ title: `${result.deletedCount} replay${result.deletedCount === 1 ? "" : "s"} deleted`,
        description: result.missingCount ? `${result.missingCount} had already been removed. Hosted video files were not deleted.` : "Hosted video files were not deleted." });
      onDeleted();
    },
    onError: (error: Error) => {
      setStep("review"); setText("");
      toast({ title: "Bulk deletion could not be confirmed", description: error.message, variant: "destructive" });
    },
  });
  useEffect(() => { setStep("review"); setText(""); deletion.reset(); }, [targets]);
  const count = targets?.length || 0;
  const confirmed = text.trim().toLowerCase() === "delete";
  return <AlertDialog open={targets !== null} onOpenChange={open => { if (!open && !deletion.isPending) onClose(); }}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{step === "review" ? `Delete ${count} selected replay${count === 1 ? "" : "s"}?` : "Type delete to confirm"}</AlertDialogTitle>
        <AlertDialogDescription>
          {step === "review"
            ? "This permanently removes the selected Vault entries and their transcripts, resource records, comments, and member progress. Hosted videos in Bunny or Vimeo are not deleted."
            : `Final confirmation: permanently delete these ${count} selected replay${count === 1 ? "" : "s"}? This cannot be undone here.`}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <ul aria-label="Replays selected for deletion" className="max-h-48 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-3 text-sm">
        {targets?.map(item => <li key={item.id} className="break-words">{item.title}</li>)}
      </ul>
      {step === "confirm" && <div className="space-y-2">
        <Label htmlFor="vault-bulk-delete-confirmation">Type delete</Label>
        <Input id="vault-bulk-delete-confirmation" value={text} autoFocus autoComplete="off" spellCheck={false}
          disabled={deletion.isPending} placeholder="delete" onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && confirmed && !deletion.isPending) { event.preventDefault(); deletion.mutate(); }
          }} />
      </div>}
      {deletion.isError && <p role="alert" className="text-sm text-destructive">{deletion.error.message}</p>}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={deletion.isPending}>Cancel</AlertDialogCancel>
        <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          disabled={deletion.isPending || (step === "confirm" && !confirmed)}
          onClick={event => {
            event.preventDefault();
            if (step === "review") { setStep("confirm"); setText(""); }
            else if (confirmed && !deletion.isPending) deletion.mutate();
          }}>
          {step === "review" ? "Yes, continue" : deletion.isPending ? "Deleting…" : `Delete ${count} permanently`}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

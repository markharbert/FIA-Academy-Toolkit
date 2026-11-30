import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as tus from "tus-js-client";
import { AlertCircle, Check, Circle, CloudUpload, Film, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BunnyVideoPlayer } from "@/components/bunny-video-player";

type MigrationState = "prepared" | "allocating" | "uploading" | "processing" | "ready" | "verified" | "completed" | "failed";
type Migration = {
  replayId: string;
  sourceUrl: string;
  sourceKind: "vimeo" | "original";
  collectionId: string;
  libraryId: string;
  videoId: string | null;
  state: MigrationState;
  error: string | null;
  sourceMeta: Record<string, unknown> | null;
  verifiedAt: string | null;
  completedAt: string | null;
};
type VaultItem = { id: string; title: string; videoUrl: string | null; provider: "vimeo" | "bunny" | "missing" | "other"; migration: Migration | null };
type Inventory = { items: VaultItem[]; summary: { vimeo: number; bunny: number; missing: number; other: number }; canRetireVimeoPicker: boolean };
type CollectionPage = { items: { guid: string; name: string }[]; hasMore: boolean };
type Inspection = { available: boolean; kind: "original" | "download" | null; quality: string | null; width: number | null; height: number | null; size: number | null; message: string };
type UploadCredentials = { videoId: string; libraryId: string; expires: number; signature: string; endpoint: string; url: string; uploadToken: string };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "include", ...init });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message || response.statusText || "Request failed.");
  return body as T;
}
const post = (url: string, body: object = {}) => api<Migration>(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const fileIdentity = (file: File) => `${file.name}:${file.size}:${file.lastModified}:${file.type}`;
const activeStates: MigrationState[] = ["allocating", "uploading", "processing"];
const stateLabel: Record<MigrationState, string> = {
  prepared: "Approved to copy", allocating: "Preparing Bunny video", uploading: "Uploading original",
  processing: "Bunny processing", ready: "Ready to verify", verified: "Verified", completed: "Cutover complete", failed: "Needs attention",
};

function formatSize(size: number | null) {
  if (size == null) return "Not available";
  if (size < 1024 ** 3) return `${Math.round(size / 1024 ** 2)} MB`;
  return `${(size / 1024 ** 3).toFixed(1)} GB`;
}

export function VaultVideoMigration({ onCommitted }: { onCommitted: () => void }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [selectedId, setSelectedId] = useState("");
  const [collectionId, setCollectionId] = useState("");
  const [sourceKind, setSourceKind] = useState<"vimeo" | "original">("vimeo");
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [inspectError, setInspectError] = useState("");
  const [approvedCopy, setApprovedCopy] = useState(false);
  const [approvedCutover, setApprovedCutover] = useState(false);
  const [reviewChecks, setReviewChecks] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState("");
  const [isLocalUploading, setIsLocalUploading] = useState(false);
  const [playbackAdvanced, setPlaybackAdvanced] = useState(false);
  const [playedSeconds, setPlayedSeconds] = useState(0);
  const uploadRef = useRef<tus.Upload | null>(null);
  const activeUploadRef = useRef(false);
  const uploadAttemptRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const playbackProofRef = useRef<{ lastSeconds: number | null; forwardEvents: number }>({ lastSeconds: null, forwardEvents: 0 });
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  const inventory = useQuery<Inventory>({
    queryKey: ["/api/admin/vault-migrations"],
    queryFn: () => api("/api/admin/vault-migrations"),
    enabled: open,
    retry: 1,
  });
  const allCollections = useQuery({
    queryKey: ["/api/admin/bunny/collections", "migration-all"],
    queryFn: async () => {
      const result: { guid: string; name: string }[] = [];
      let page = 1;
      let more = true;
      while (more) {
        const data = await api<CollectionPage>(`/api/admin/bunny/collections?page=${page}`);
        result.push(...data.items);
        more = data.hasMore;
        page += 1;
      }
      return result;
    },
    enabled: open,
    retry: 1,
  });
  const items = inventory.data?.items ?? [];
  const selected = items.find((item) => item.id === selectedId) ?? null;
  const migration = selected?.migration ?? null;
  const canPoll = open && !!selectedId && !!migration && activeStates.includes(migration.state);
  const playbackResetKey = `${selectedId}:${migration?.videoId ?? ""}:${migration?.state === "ready" ? "ready" : "not-ready"}`;
  const list = useMemo(() => {
    const term = search.trim().toLowerCase();
    return items.filter((item) => (filter === "all" || item.provider === filter)
      && (!term || `${item.title} ${item.videoUrl ?? ""}`.toLowerCase().includes(term)));
  }, [items, search, filter]);

  const inspect = useMutation({
    mutationFn: (id: string) => api<Inspection>(`/api/admin/vault-migrations/${encodeURIComponent(id)}/inspect`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) }),
    onSuccess: (result, id) => { if (id === selectedIdRef.current) { setInspection(result); setInspectError(""); } },
    onError: (error: Error, id) => { if (id === selectedIdRef.current) setInspectError(error.message); },
  });
  const refreshInventory = () => qc.invalidateQueries({ queryKey: ["/api/admin/vault-migrations"] });
  const prepare = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: "vimeo" | "original" }) => post(`/api/admin/vault-migrations/${encodeURIComponent(id)}/prepare`, { collectionId, sourceKind: kind, reviewed: true }),
    onSuccess: (result) => { qc.setQueryData<Inventory>(["/api/admin/vault-migrations"], (old) => old ? { ...old, items: old.items.map((item) => item.id === result.replayId ? { ...item, migration: result } : item) } : old); setApprovedCopy(false); setUploadError(""); },
    onError: (error: Error) => setUploadError(error.message),
  });
  const transfer = useMutation({
    mutationFn: (id: string) => post(`/api/admin/vault-migrations/${encodeURIComponent(id)}/transfer`),
    onSuccess: (result) => { qc.setQueryData<Inventory>(["/api/admin/vault-migrations"], (old) => old ? { ...old, items: old.items.map((item) => item.id === result.replayId ? { ...item, migration: result } : item) } : old); setUploadError(""); },
    onError: (error: Error) => setUploadError(error.message),
  });
  const statusMutation = useMutation({
    mutationFn: (id: string) => post(`/api/admin/vault-migrations/${encodeURIComponent(id)}/status`),
    onSuccess: (result) => { qc.setQueryData<Inventory>(["/api/admin/vault-migrations"], (old) => old ? { ...old, items: old.items.map((item) => item.id === result.replayId ? { ...item, migration: result } : item) } : old); },
    onError: (error: Error) => setUploadError(error.message),
  });
  const verify = useMutation({
    mutationFn: (id: string) => post(`/api/admin/vault-migrations/${encodeURIComponent(id)}/verify`, { playbackConfirmed: true }),
    onSuccess: (result) => { qc.setQueryData<Inventory>(["/api/admin/vault-migrations"], (old) => old ? { ...old, items: old.items.map((item) => item.id === result.replayId ? { ...item, migration: result } : item) } : old); setReviewChecks(false); },
    onError: (error: Error) => setUploadError(error.message),
  });
  const commit = useMutation({
    mutationFn: (id: string) => post(`/api/admin/vault-migrations/${encodeURIComponent(id)}/commit`, { reviewed: true }),
    onSuccess: (result) => {
      qc.setQueryData<Inventory>(["/api/admin/vault-migrations"], (old) => old ? { ...old, items: old.items.map((item) => item.id === result.replayId ? { ...item, migration: result, provider: "bunny", videoUrl: result.videoId ? `https://iframe.mediadelivery.net/embed/${result.libraryId}/${result.videoId}` : item.videoUrl } : item) } : old);
      onCommitted();
      setApprovedCutover(false);
      void refreshInventory();
    },
    onError: (error: Error) => setUploadError(error.message),
  });

  useEffect(() => {
    if (!canPoll) return;
    const timer = window.setInterval(() => {
      if (selectedIdRef.current) statusMutation.mutate(selectedIdRef.current);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [canPoll]);
  useEffect(() => () => {
    if (uploadRef.current && activeUploadRef.current) void uploadRef.current.abort(false);
  }, []);
  useEffect(() => {
    setApprovedCopy(false);
    setApprovedCutover(false);
    setReviewChecks(false);
    setFile(null);
    setUploadProgress(0);
    setUploadError("");
  }, [selectedId]);
  useEffect(() => {
    setPlaybackAdvanced(false);
    setPlayedSeconds(0);
    playbackProofRef.current = { lastSeconds: null, forwardEvents: 0 };
  }, [playbackResetKey]);
  useEffect(() => {
    if (open) return;
    setSelectedId("");
  }, [open]);

  function selectItem(item: VaultItem) {
    if (isLocalUploading) return;
    const changed = selectedIdRef.current !== item.id;
    if (changed) {
      setInspection(null);
      setInspectError("");
      setFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
    selectedIdRef.current = item.id;
    setSelectedId(item.id);
    if (!item.migration && item.provider === "vimeo" && (changed || !inspection)) void inspect.mutate(item.id);
  }

  async function beginOriginalUpload() {
    if (!selected || !migration || !file || isLocalUploading) return;
    setUploadError("");
    const attempt = ++uploadAttemptRef.current;
    setIsLocalUploading(true);
    activeUploadRef.current = true;
    const item = selected;
    try {
      const creds = await api<UploadCredentials>(`/api/admin/vault-migrations/${encodeURIComponent(item.id)}/upload`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filetype: file.type || `video/${file.name.split(".").pop()?.toLowerCase() || "mp4"}`, size: file.size }),
      });
      if (attempt !== uploadAttemptRef.current || !open) return;
      const upload = new tus.Upload(file, {
        endpoint: creds.endpoint,
        headers: { AuthorizationSignature: creds.signature, AuthorizationExpire: String(creds.expires), VideoId: creds.videoId, LibraryId: creds.libraryId },
        metadata: { filetype: file.type || `video/${file.name.split(".").pop()?.toLowerCase() || "mp4"}`, title: item.title },
        uploadSize: file.size,
        retryDelays: [0, 1000, 3000, 5000, 10000],
        fingerprint: async (currentFile) => `fia-vault-migration:${item.id}:${creds.videoId}:${fileIdentity(currentFile)}`,
        onError: (error) => { activeUploadRef.current = false; setIsLocalUploading(false); setUploadError(error.message || "Upload paused unexpectedly. Reselect the same file to retry."); uploadRef.current = null; },
        onProgress: (uploaded, total) => setUploadProgress(total ? Math.round(uploaded / total * 100) : 0),
        onSuccess: () => { activeUploadRef.current = false; setIsLocalUploading(false); uploadRef.current = null; setUploadProgress(100); void statusMutation.mutate(item.id); },
      });
      uploadRef.current = upload;
      activeUploadRef.current = true;
      const previous = await upload.findPreviousUploads();
      if (attempt !== uploadAttemptRef.current || !open) return;
      const previousMatch = previous[0];
      if (previousMatch) upload.resumeFromPreviousUpload(previousMatch);
      upload.start();
    } catch (error) {
      if (attempt !== uploadAttemptRef.current) return;
      activeUploadRef.current = false;
      setIsLocalUploading(false);
      uploadRef.current = null;
      setUploadError(error instanceof Error ? error.message : "Could not authorize this migration upload.");
    }
  }

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen && isLocalUploading) {
      uploadAttemptRef.current += 1;
      if (uploadRef.current && activeUploadRef.current) void uploadRef.current.abort(false);
      uploadRef.current = null;
      activeUploadRef.current = false;
      setIsLocalUploading(false);
      setUploadError("The local upload was paused when this panel closed. Reopen the same replay and reselect the same file to resume. Vimeo server-side copy continues independently.");
      setFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
    setOpen(nextOpen);
  }

  function recordPlaybackProgress(seconds: number) {
    setPlayedSeconds(seconds);
    const previous = playbackProofRef.current.lastSeconds;
    if (previous !== null && seconds > previous + 0.05 && seconds - previous < 3) {
      playbackProofRef.current.forwardEvents += 1;
      if (playbackProofRef.current.forwardEvents >= 2) setPlaybackAdvanced(true);
    }
    playbackProofRef.current.lastSeconds = seconds;
  }

  const busy = prepare.isPending || transfer.isPending || verify.isPending || commit.isPending;
  const statusError = statusMutation.error instanceof Error ? statusMutation.error.message : "";
  const sourceEligible = selected?.provider === "vimeo" || !!selected?.migration;
  const canPrepare = !!selected && sourceEligible && !!collectionId && approvedCopy && (sourceKind === "original" || !!inspection?.available) && (!migration || migration.state === "failed");
  const isUploadingState = migration ? activeStates.includes(migration.state) : false;

  return <>
    <Button type="button" variant="outline" onClick={() => setOpen(true)} className="border-violet-200 bg-white/80 shadow-sm">
      <RefreshCw className="mr-2 h-4 w-4 text-violet-700" /> Migrate videos
    </Button>
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent className="flex max-h-[94dvh] w-[min(1080px,calc(100vw-1.25rem))] max-w-none flex-col gap-0 overflow-hidden p-0 sm:rounded-xl">
        <DialogHeader className="border-b border-violet-100 px-5 py-4 text-left sm:px-6">
          <div className="flex items-start gap-3 pr-8">
            <span className="mt-0.5 rounded-lg bg-violet-100 p-2 text-violet-700"><CloudUpload className="h-5 w-5" /></span>
            <div><DialogTitle>Move replay videos to Bunny</DialogTitle><DialogDescription className="mt-1 max-w-2xl">Copy and verify each video first. Members keep the same replay and its data; Vimeo stays unchanged until you approve cutover separately.</DialogDescription></div>
          </div>
        </DialogHeader>
        <div className="grid min-h-0 flex-1 overflow-y-auto md:grid-cols-[minmax(300px,0.85fr)_minmax(0,1.15fr)]">
          <aside className="border-b border-violet-100 p-4 sm:p-5 md:border-b-0 md:border-r">
            <div className="grid grid-cols-2 gap-2">
              {[["Vimeo", inventory.data?.summary.vimeo ?? 0], ["Bunny", inventory.data?.summary.bunny ?? 0], ["Missing URL", inventory.data?.summary.missing ?? 0], ["Other URL", inventory.data?.summary.other ?? 0]].map(([label, count]) =>
                <div key={label} className="rounded-lg border border-violet-100 bg-violet-50/40 px-3 py-2"><p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">{label}</p><p className="mt-0.5 text-xl font-semibold text-slate-900">{count}</p></div>)}
            </div>
            {inventory.data?.canRetireVimeoPicker && <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs leading-5 text-emerald-900">All migrations are verified or complete. Vimeo picker retirement is eligible for review; it is not changed by this tool.</p>}
            <div className="mt-4 grid gap-2 sm:grid-cols-[1fr_130px]">
              <div className="relative"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-violet-500" /><Input aria-label="Search video inventory" className="pl-9" placeholder="Search titles or URLs" value={search} onChange={(event) => setSearch(event.target.value)} /></div>
              <Select value={filter} onValueChange={setFilter}><SelectTrigger aria-label="Filter providers"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All sources</SelectItem><SelectItem value="vimeo">Vimeo</SelectItem><SelectItem value="bunny">Bunny</SelectItem><SelectItem value="missing">Missing</SelectItem><SelectItem value="other">Other</SelectItem></SelectContent></Select>
            </div>
            {inventory.isPending ? <div className="mt-4 space-y-2">{[1, 2, 3, 4].map((n) => <div key={n} className="h-[62px] animate-pulse rounded-lg bg-violet-100/70" />)}</div>
              : inventory.isError ? <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm"><p className="font-medium text-destructive">Couldn’t load the migration inventory.</p><Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void inventory.refetch()}>Try again</Button></div>
              : list.length === 0 ? <div className="mt-4 rounded-lg border border-dashed border-violet-200 p-8 text-center"><Film className="mx-auto h-7 w-7 text-violet-300" /><p className="mt-2 text-sm font-medium">No matching replays</p><p className="mt-1 text-xs text-slate-500">Adjust the search or source filter.</p></div>
              : <div className="mt-3 max-h-[42dvh] space-y-1 overflow-y-auto pr-1">{list.map((item) => <button key={item.id} type="button" disabled={isLocalUploading} onClick={() => selectItem(item)} className={`w-full rounded-lg border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${selectedId === item.id ? "border-violet-400 bg-violet-50 ring-1 ring-violet-200" : "border-transparent hover:border-violet-100 hover:bg-violet-50/50"}`}>
                <span className="flex items-start justify-between gap-2"><span className="min-w-0"><span className="block truncate text-sm font-semibold text-slate-900">{item.title}</span><span className="mt-1 block truncate text-xs text-slate-500">{item.videoUrl || "No video URL"}</span></span><Badge variant={item.provider === "vimeo" ? "secondary" : "outline"} className="shrink-0 capitalize">{item.migration ? stateLabel[item.migration.state] : item.provider}</Badge></span>
              </button>)}</div>}
          </aside>
          <section className="min-w-0 p-4 sm:p-6">
            {!selected ? <div className="flex min-h-64 flex-col items-center justify-center rounded-xl border border-dashed border-violet-200 bg-violet-50/30 px-6 text-center"><ShieldCheck className="h-9 w-9 text-violet-400" /><h3 className="mt-3 font-semibold text-slate-900">Review before moving</h3><p className="mt-1 max-w-sm text-sm leading-6 text-slate-600">Select a Vimeo replay to inspect its source and begin a reversible copy. Missing and other links remain visible in the inventory but cannot be migrated here.</p></div>
              : <div className="space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-xs font-bold uppercase tracking-wider text-violet-700">Selected replay</p><h3 className="mt-1 text-lg font-bold text-slate-950">{selected.title}</h3><p className="mt-1 break-all text-xs text-slate-500">{selected.videoUrl || "No video URL"}</p></div>{migration && <Badge className={migration.state === "failed" ? "bg-destructive text-white" : migration.state === "verified" || migration.state === "completed" ? "bg-emerald-700 text-white" : "bg-violet-700 text-white"}>{stateLabel[migration.state]}</Badge>}</div>
                {uploadError && <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"><p className="font-medium text-destructive">Action could not complete</p><p className="mt-1 text-slate-700">{uploadError}</p><p className="mt-1 text-xs text-slate-600">Your replay and current source remain unchanged. Retry when ready.</p></div>}
                {allCollections.isError && <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">Couldn’t load Bunny collections. <button type="button" className="underline" onClick={() => void allCollections.refetch()}>Retry</button></div>}
                {!sourceEligible ? <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-950">This source is not a Vimeo video. It stays in the inventory and is not eligible for this migration workflow.</div>
                  : <>
                    <div className="rounded-lg border border-violet-100 bg-violet-50/50 p-4">
                      <p className="text-sm font-semibold text-slate-900">What this migration changes</p>
                      <p className="mt-1 text-sm leading-6 text-slate-600">The copy step adds a Bunny storage copy and may introduce new storage and delivery costs. It never deletes Vimeo originals and does not change Vimeo, member access, the replay record, or associated data. Cutover is a separate approval after playback verification.</p>
                    </div>
                    {!migration && <div className="space-y-3 rounded-lg border p-4">
                      <div className="flex items-center justify-between gap-3"><div><p className="font-semibold text-slate-900">1. Inspect source</p><p className="mt-1 text-xs text-slate-500">Inspection is read-only; it does not allocate a Bunny video.</p></div><Button type="button" size="sm" variant="outline" disabled={inspect.isPending} onClick={() => void inspect.mutate(selected.id)}><RefreshCw className={`mr-2 h-3.5 w-3.5 ${inspect.isPending ? "animate-spin" : ""}`} />{inspection ? "Inspect again" : "Inspect source"}</Button></div>
                      {inspectError && <p role="alert" className="text-sm text-destructive">{inspectError}</p>}
                      {inspection && <div className={`rounded-md p-3 text-sm ${inspection.available ? "bg-emerald-50 text-emerald-950" : "bg-amber-50 text-amber-950"}`}><p className="font-medium">{inspection.message}</p><p className="mt-1 text-xs">{inspection.kind ? `Source option: ${inspection.kind}` : "No source option reported"}{inspection.quality ? ` · ${inspection.quality}` : ""}{inspection.width && inspection.height ? ` · ${inspection.width} × ${inspection.height}` : ""}{inspection.size != null ? ` · ${formatSize(inspection.size)}` : ""}</p></div>}
                      <div className="grid gap-2 sm:grid-cols-[1fr_1fr]">
                        <Select value={collectionId} onValueChange={setCollectionId}><SelectTrigger aria-label="Bunny destination collection"><SelectValue placeholder="Choose Bunny collection" /></SelectTrigger><SelectContent>{(allCollections.data ?? []).map((collection) => <SelectItem key={collection.guid} value={collection.guid}>{collection.name}</SelectItem>)}</SelectContent></Select>
                        <Select value={sourceKind} onValueChange={(value: "vimeo" | "original") => setSourceKind(value)}><SelectTrigger aria-label="Migration source"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="vimeo">Copy from Vimeo</SelectItem><SelectItem value="original">Upload local original file</SelectItem></SelectContent></Select>
                      </div>
                      {sourceKind === "original" && <p className="text-xs leading-5 text-slate-600">Local original means you will provide the original video file below. It is not a saved hosted URL.</p>}
                      <label className="flex cursor-pointer items-start gap-2 text-xs leading-5 text-slate-700"><Checkbox checked={approvedCopy} onCheckedChange={(checked) => setApprovedCopy(checked === true)} /><span>I approve creating a storage copy in Bunny and understand this may add storage and delivery cost. Vimeo remains unchanged.</span></label>
                      <Button type="button" disabled={!canPrepare || busy || allCollections.isLoading} onClick={() => prepare.mutate({ id: selected.id, kind: sourceKind })}>{prepare.isPending ? "Preparing…" : "Approve copy and prepare"}</Button>
                    </div>}
                    {migration && <>
                      {migration.error && <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"><p className="flex items-center gap-2 font-semibold text-destructive"><AlertCircle className="h-4 w-4" />Migration needs attention</p><p className="mt-1 text-slate-700">{migration.error}</p></div>}
                      <div className="rounded-md bg-violet-50 p-3 text-xs leading-5 text-slate-700"><p><strong>Destination collection:</strong> {allCollections.data?.find((collection) => collection.guid === migration.collectionId)?.name || "Collection name unavailable"} <span className="text-slate-500">({migration.collectionId})</span></p><p className="mt-1 break-all"><strong>Bunny video ID:</strong> {migration.videoId || "Not assigned yet"}</p>{migration.sourceUrl && <p className="mt-2"><a href={migration.sourceUrl} target="_blank" rel="noreferrer" className="font-semibold text-violet-800 underline">Open original Vimeo source for comparison</a></p>}</div>
                      {statusError && <p role="alert" className="text-sm text-destructive">Status check failed: {statusError}</p>}
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-violet-100 p-4">
                        <div><p className="font-semibold text-slate-900">2. Copy and check progress</p><p className="mt-1 text-xs text-slate-600">Retries use the existing Bunny target video; no normal replay upload is created.</p></div>
                        <div className="flex flex-wrap gap-2">
                          <Button type="button" size="sm" variant="outline" disabled={statusMutation.isPending} onClick={() => statusMutation.mutate(selected.id)}><RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${statusMutation.isPending ? "animate-spin" : ""}`} />Check status</Button>
                          {migration.sourceKind === "vimeo" && ["prepared", "failed", "uploading", "allocating"].includes(migration.state) && <Button type="button" size="sm" disabled={transfer.isPending} onClick={() => transfer.mutate(selected.id)}>{transfer.isPending ? "Starting copy…" : migration.state === "prepared" ? "Start Vimeo copy" : "Resume / retry copy"}</Button>}
                        </div>
                        {migration.sourceKind === "vimeo" && ["uploading", "allocating"].includes(migration.state) && <p className="basis-full text-xs leading-5 text-slate-600">A Vimeo copy may still be active. Check status first; if it is stalled or interrupted, retry the copy. The server may reject a duplicate while the current transfer is running.</p>}
                      </div>
                      {migration.sourceKind === "original" && ["prepared", "failed", "uploading", "allocating"].includes(migration.state) && <>
                        <div className="rounded-lg border border-violet-100 p-4">
                          <p className="font-semibold text-slate-900">Upload the local original</p><p className="mt-1 text-xs leading-5 text-slate-600">This uploads directly to the existing migration target. Reselect the same file to resume an interrupted upload.</p>
                          <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end"><div><Label htmlFor="migration-original-file">Original video file</Label><Input ref={fileInputRef} id="migration-original-file" className="mt-1" type="file" accept="video/*,.mkv,.mov,.m4v,.avi" disabled={isLocalUploading} onChange={(event) => { const next = event.target.files?.[0] ?? null; setFile(next); setUploadProgress(0); setUploadError(""); }} /></div><Button type="button" disabled={!file || isLocalUploading} onClick={() => void beginOriginalUpload()}><CloudUpload className="mr-2 h-4 w-4" />{isLocalUploading ? "Uploading…" : migration.state === "failed" ? "Retry upload" : "Upload to migration target"}</Button></div>
                          {file && <p className="mt-2 text-xs text-slate-500">{file.name} · {formatSize(file.size)}</p>}
                          {uploadProgress > 0 && <div className="mt-3"><div className="mb-1 flex justify-between text-xs text-slate-600"><span>Upload progress</span><span>{uploadProgress}%</span></div><div className="h-2 overflow-hidden rounded bg-violet-100"><div className="h-full bg-violet-700 transition-[width]" style={{ width: `${uploadProgress}%` }} /></div></div>}
                        </div>
                      </>}
                      {isUploadingState && <div className="rounded-md bg-violet-50 px-3 py-2 text-xs text-violet-900">Progress is checked automatically while this dialog is open.</div>}
                      {(migration.state === "ready" || migration.state === "verified" || migration.state === "completed") && migration.videoId && <>
                        <div className="space-y-3 rounded-lg border border-emerald-200 bg-emerald-50/30 p-4">
                          <div><p className="font-semibold text-slate-900">3. Verify Bunny playback</p><p className="mt-1 text-xs leading-5 text-slate-600">Play the video and confirm it advances. Then check the audio, seek, and compare it with the source before recording verification.</p></div>
                          <BunnyVideoPlayer key={`${selected.id}-${migration.videoId}-${migration.state}`} playbackEndpoint={`/api/admin/bunny/videos/${encodeURIComponent(migration.videoId)}/playback`} title={selected.title} onPlaybackProgress={recordPlaybackProgress} />
                          <p className="text-xs text-slate-600">{playbackAdvanced ? `Playback advanced across multiple playback updates to ${Math.floor(playedSeconds)} seconds.` : "Start playback and let it advance across at least two playback updates before verification."}</p>
                          <label className="flex cursor-pointer items-start gap-2 text-xs leading-5 text-slate-700"><Checkbox checked={reviewChecks} onCheckedChange={(checked) => setReviewChecks(checked === true)} /><span>I checked audio, seeking, and that the Bunny playback matches the Vimeo source.</span></label>
                          {migration.state === "ready" && <Button type="button" disabled={!playbackAdvanced || !reviewChecks || verify.isPending} onClick={() => verify.mutate(selected.id)}>{verify.isPending ? "Recording verification…" : "Confirm playback verification"}</Button>}
                          {migration.state === "verified" && <p className="flex items-center gap-2 text-sm font-semibold text-emerald-900"><Check className="h-4 w-4" />Verified{migration.verifiedAt ? ` ${new Date(migration.verifiedAt).toLocaleString()}` : ""}. Vimeo is still unchanged.</p>}
                        </div>
                      </>}
                      {(migration.state === "verified" || migration.state === "completed") && <div className="rounded-lg border border-violet-200 p-4">
                        <p className="font-semibold text-slate-900">4. Approve member cutover</p><p className="mt-1 text-xs leading-5 text-slate-600">This separate action rechecks readiness and replaces only this replay’s video URL, only if it is still unchanged. Replay content and all associated data remain intact.</p>
                        {migration.state === "completed" ? <p className="mt-3 flex items-center gap-2 text-sm font-semibold text-emerald-800"><Check className="h-4 w-4" />Cutover complete. The replay now points to Bunny.</p> : <><label className="mt-3 flex cursor-pointer items-start gap-2 text-xs leading-5 text-slate-700"><Checkbox checked={approvedCutover} onCheckedChange={(checked) => setApprovedCutover(checked === true)} /><span>I reviewed and approve replacing the replay’s Vimeo URL with its verified Bunny URL.</span></label><Button type="button" className="mt-3" disabled={!approvedCutover || commit.isPending} onClick={() => commit.mutate(selected.id)}>{commit.isPending ? "Checking and switching…" : "Approve cutover for this replay"}</Button></>}
                      </div>}
                    </>}
                  </>}
              </div>}
            <div className="mt-5 flex items-center gap-2 border-t border-violet-100 pt-3 text-xs text-slate-500"><Circle className="h-2.5 w-2.5 fill-violet-500 text-violet-500" />No automatic cutover. Closing pauses a local file upload; Vimeo server-side copy continues. You can reopen to check status or resume.</div>
          </section>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}

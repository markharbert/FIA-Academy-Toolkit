import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as tus from "tus-js-client";
import { AlertCircle, Check, ChevronLeft, ChevronRight, Film, FolderPlus, Loader2, Pause, Play, RefreshCw, Search, UploadCloud, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { fingerprintVideo } from "@/lib/video-fingerprint";

export type BunnyVideo = {
  guid: string;
  title: string;
  status: number;
  url: string;
  thumbnailUrl: string | null;
  durationMinutes: number | null;
  collectionId?: string;
};

type BunnyCollection = { guid: string; name: string };
type PageResult<T> = { items: T[]; hasMore: boolean };
type BunnyConfig = { configured: boolean; missing: string[] };
type UploadCredentials = {
  kind?: "upload";
  uploadUrl?: string;
  videoId: string;
  libraryId: string;
  signature: string;
  expires: number;
  endpoint: string;
  url: string;
  uploadToken: string;
};
type UploadRecord = {
  sha256?: string;
  owner?: string;
  uploadUrl?: string;
  replayId: string;
  videoId: string;
  uploadToken: string;
  fingerprint: string;
  title: string;
  filetype: string;
  size: number;
  collectionId?: string;
  credentials?: UploadCredentials;
};
type UploadPhase = "idle" | "uploading" | "paused" | "error" | "encoding" | "ready" | "failed";

const PAGE_SIZE = 24;
const MAX_FILE_SIZE = 20 * 1024 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set(["mp4", "mov", "mkv", "webm", "m4v", "avi"]);
const recordKey = (replayId: string) => `fia-bunny-upload:${replayId}`;

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "include", ...init });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = payload && typeof payload.message === "string" ? payload.message : response.statusText;
    throw Object.assign(new Error(message || `Request failed (${response.status})`), {
      code: payload?.code, videos: payload?.videos, total: payload?.total,
    });
  }
  return payload as T;
}

export function forgetBunnyUpload(replayId: string, videoId: string) {
  try {
    if (readUploadRecord(replayId)?.videoId === videoId) window.localStorage.removeItem(recordKey(replayId));
  } catch { console.warn("Could not clear this browser's saved Bunny upload."); }
}

function readUploadRecord(replayId: string): UploadRecord | null {
  try {
    const value = window.localStorage.getItem(recordKey(replayId));
    if (!value) return null;
    const parsed = JSON.parse(value) as UploadRecord;
    return parsed.replayId === replayId ? parsed : null;
  } catch {
    return null;
  }
}

function formatBytes(bytes: number) {
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function formatDuration(minutes: number | null) {
  if (minutes == null) return "Duration unavailable";
  const totalMinutes = Math.max(0, Math.round(minutes));
  return `${Math.floor(totalMinutes / 60)}h ${String(totalMinutes % 60).padStart(2, "0")}m`;
}

function fileFingerprint(file: File) {
  return `${file.name}:${file.size}:${file.lastModified}:${file.type}`;
}

function fileTypeAllowed(file: File) {
  const extension = file.name.split(".").pop()?.toLowerCase() || "";
  return file.type.startsWith("video/") || ALLOWED_EXTENSIONS.has(extension);
}

function statusLabel(status: number) {
  const labels: Record<number, string> = {
    0: "Created",
    1: "Uploaded",
    2: "Processing",
    3: "Transcoding",
    4: "Finished",
    5: "Processing failed",
    6: "Upload failed",
    7: "JIT segmenting",
    8: "JIT playlists created",
  };
  return labels[status] || "Unknown status";
}

export function BunnyVideoPicker({ replayId, onSelect }: { replayId: string; onSelect: (video: BunnyVideo) => void }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [collectionId, setCollectionId] = useState("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [page, setPage] = useState(1);
  const [newCollectionName, setNewCollectionName] = useState("");
  const [showCollectionForm, setShowCollectionForm] = useState(false);
  const [selectedVideo, setSelectedVideo] = useState<BunnyVideo | null>(null);
  const [detailsError, setDetailsError] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [uploadRecord, setUploadRecord] = useState<UploadRecord | null>(() => readUploadRecord(replayId));
  const [uploadPhase, setUploadPhase] = useState<UploadPhase>("idle");
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState("");
  const [uploadingVideoId, setUploadingVideoId] = useState<string | null>(null);
  const [closePrompt, setClosePrompt] = useState(false);
  const [fileError, setFileError] = useState("");
  const uploadRef = useRef<tus.Upload | null>(null);
  const activeRef = useRef(false);
  const [preparing, setPreparing] = useState(false);
  const preparingRef = useRef(false);
  const checkAbort = useRef<AbortController | null>(null);
  const hashCache = useRef<{ file: File; sha256: string } | null>(null);
  const [checkProgress, setCheckProgress] = useState(0);
  const [reuseNotice, setReuseNotice] = useState("");
  const [review, setReview] = useState<{ videos: Array<{ id: string; title: string }>; total: number } | null>(null);
  const [reviewConfirmed, setReviewConfirmed] = useState(false);

  const configQuery = useQuery<BunnyConfig>({
    queryKey: ["/api/admin/bunny/config"],
    queryFn: () => api("/api/admin/bunny/config"),
    enabled: open,
    retry: 1,
  });
  const collectionsQuery = useQuery<BunnyCollection[]>({
    queryKey: ["/api/admin/bunny/collections", "all-pages"],
    queryFn: async () => {
      const all: BunnyCollection[] = [];
      let currentPage = 1;
      let hasMore = true;
      while (hasMore) {
        const result = await api<PageResult<BunnyCollection>>(`/api/admin/bunny/collections?page=${currentPage}`);
        all.push(...result.items);
        hasMore = result.hasMore;
        currentPage += 1;
      }
      return all;
    },
    enabled: open && configQuery.data?.configured === true,
  });
  const videosQuery = useQuery<PageResult<BunnyVideo>>({
    queryKey: ["/api/admin/bunny/videos", page, collectionId, debouncedSearch],
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page) });
      if (collectionId !== "all") params.set("collection", collectionId);
      if (debouncedSearch) params.set("search", debouncedSearch);
      return api(`/api/admin/bunny/videos?${params.toString()}`);
    },
    enabled: open && configQuery.data?.configured === true,
    placeholderData: (previous) => previous,
  });
  const uploadVideoQuery = useQuery<BunnyVideo>({
    queryKey: ["/api/admin/bunny/videos", uploadingVideoId],
    queryFn: () => api(`/api/admin/bunny/videos/${encodeURIComponent(uploadingVideoId!)}`),
    enabled: open && !!uploadingVideoId && uploadPhase === "encoding",
    refetchInterval: (query) => [4, 5, 6].includes(query.state.data?.status ?? -1) ? false : 5000,
    retry: 1,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (uploadVideoQuery.data?.status === 4) {
      setUploadPhase("ready");
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/bunny/videos"] });
    } else if (uploadVideoQuery.data && [5, 6].includes(uploadVideoQuery.data.status)) {
      setUploadPhase("failed");
    }
  }, [uploadVideoQuery.data, uploadPhase, queryClient]);

  useEffect(() => {
    setUploadRecord(readUploadRecord(replayId));
    setFile(null);
    setUploadPhase("idle");
    setUploadingVideoId(null);
    setUploadProgress(0);
    setUploadError("");
  }, [replayId]);

  useEffect(() => () => {
    checkAbort.current?.abort();
    if (uploadRef.current && activeRef.current) void uploadRef.current.abort(false);
  }, []);

  useEffect(() => {
    if (uploadPhase !== "uploading" || !uploadRecord?.sha256 || !uploadRecord.owner) return;
    const record = uploadRecord;
    const interval = window.setInterval(() => {
      void api(`/api/admin/training-replays/${replayId}/bunny-upload/${record.videoId}/lease`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sha256: record.sha256, owner: record.owner }),
      }).catch(() => {
        void uploadRef.current?.abort(false);
        activeRef.current = false;
        setUploadPhase("error");
        setUploadError("The upload lease could not be refreshed. Recheck and resume this file; a second Bunny video will not be created.");
      });
    }, 45_000);
    return () => window.clearInterval(interval);
  }, [uploadPhase, uploadRecord?.videoId, uploadRecord?.sha256, uploadRecord?.owner, replayId]);

  const createCollectionMutation = useMutation({
    mutationFn: (name: string) => api<BunnyCollection>("/api/admin/bunny/collections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }),
    onSuccess: (collection) => {
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/bunny/collections"] });
      setCollectionId(collection.guid);
      setShowCollectionForm(false);
      setNewCollectionName("");
      toast({ title: "Collection created", description: collection.name });
    },
    onError: (error: Error) => toast({ title: "Couldn’t create collection", description: error.message, variant: "destructive" }),
  });

  const collections = collectionsQuery.data ?? [];
  const videos = videosQuery.data?.items ?? [];
  const selectedIsReady = selectedVideo?.status === 4;
  const uploadingVideo = uploadVideoQuery.data;
  const activeUpload = uploadPhase === "uploading";
  const canStartUpload = configQuery.data?.configured && !!file && !!title.trim() && !activeUpload;
  const collectionName = useMemo(
    () => collections.find((collection) => collection.guid === collectionId)?.name,
    [collections, collectionId],
  );

  function saveUploadRecord(record: UploadRecord) {
    setUploadRecord(record);
    window.localStorage.setItem(recordKey(replayId), JSON.stringify(record));
  }

  async function getCredentials(videoId: string, token: string) {
    const credentials = await api<UploadCredentials>(`/api/admin/training-replays/${encodeURIComponent(replayId)}/bunny-upload/${encodeURIComponent(videoId)}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uploadToken: token }),
    });
    return credentials;
  }

  function beginTusUpload(currentFile: File, record: UploadRecord, credentials: UploadCredentials, resume: boolean) {
    setUploadError("");
    setUploadProgress(0);
    setUploadPhase("uploading");
    setUploadingVideoId(record.videoId);
    activeRef.current = true;
    const upload = new tus.Upload(currentFile, {
      endpoint: credentials.endpoint,
      headers: {
        AuthorizationSignature: credentials.signature,
        AuthorizationExpire: String(credentials.expires),
        LibraryId: credentials.libraryId,
        VideoId: credentials.videoId,
      },
      metadata: {
        title: record.title,
        filetype: record.filetype,
        ...(record.collectionId ? { collection: record.collectionId } : {}),
        videoId: record.videoId,
      },
      retryDelays: [0, 1000, 3000, 5000, 10000],
      chunkSize: 8 * 1024 ** 2,
      onBeforeRequest: async request => {
        if (request.getMethod() !== "PATCH" || !record.sha256 || !record.owner || !upload.url) return;
        if (record.uploadUrl === upload.url) return;
        await api(`/api/admin/training-replays/${replayId}/bunny-upload/${record.videoId}/lease`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sha256: record.sha256, owner: record.owner, uploadUrl: upload.url }),
        });
        record.uploadUrl = upload.url;
        saveUploadRecord(record);
      },
      onError: (error) => {
        activeRef.current = false;
        setUploadPhase("error");
        setUploadError(error.message || "The upload stopped unexpectedly.");
        uploadRef.current = null;
      },
      onProgress: (bytesUploaded, bytesTotal) => setUploadProgress(bytesTotal ? Math.round((bytesUploaded / bytesTotal) * 100) : 0),
      onSuccess: () => {
        activeRef.current = false;
        uploadRef.current = null;
        setUploadProgress(100);
        setUploadPhase("encoding");
        void queryClient.invalidateQueries({ queryKey: ["/api/admin/bunny/videos"] });
        void queryClient.invalidateQueries({ queryKey: ["/api/admin/bunny/videos", record.videoId] });
      },
    });
    uploadRef.current = upload;
    const start = async () => {
      try {
        if (resume) {
          const previousUploads = await upload.findPreviousUploads();
          const matchingUpload = previousUploads.find((previous) => previous.metadata?.videoId === record.videoId);
          if (matchingUpload) upload.resumeFromPreviousUpload(matchingUpload);
          else if (record.uploadUrl) upload.resumeFromPreviousUpload({
            uploadUrl: record.uploadUrl, parallelUploadUrls: null, size: currentFile.size,
            metadata: { videoId: record.videoId }, creationTime: new Date().toISOString(), urlStorageKey: "",
          });
        }
        upload.start();
      } catch (error) {
        activeRef.current = false;
        setUploadPhase("error");
        setUploadError(error instanceof Error ? error.message : "Couldn’t resume this upload.");
      }
    };
    void start();
  }

  async function startUpload(resume = false, reviewedVideoIds?: string[]) {
    if (!file || !title.trim() || preparingRef.current) return;
    const source = file;
    preparingRef.current = true; setPreparing(true); setCheckProgress(0); setReuseNotice("");
    const controller = new AbortController(); checkAbort.current = controller;
    setFileError("");
    setUploadError("");
    try {
      let record: UploadRecord;
      let credentials: UploadCredentials;
      if (resume && uploadRecord && !uploadRecord.sha256 && uploadRecord.fingerprint === fileFingerprint(source)) {
        record = uploadRecord;
        const currentVideo = await api<BunnyVideo>(`/api/admin/bunny/videos/${encodeURIComponent(record.videoId)}`);
        if (currentVideo.status === 4) {
          queryClient.setQueryData(["/api/admin/bunny/videos", record.videoId], currentVideo);
          setUploadingVideoId(record.videoId);
          setUploadPhase("ready");
          return;
        }
        if ([5, 6].includes(currentVideo.status)) {
          queryClient.setQueryData(["/api/admin/bunny/videos", record.videoId], currentVideo);
          setUploadingVideoId(record.videoId);
          setUploadPhase("failed");
          return;
        }
        if (currentVideo.status !== 0) {
          queryClient.setQueryData(["/api/admin/bunny/videos", record.videoId], currentVideo);
          setUploadingVideoId(record.videoId);
          setUploadPhase("encoding");
          return;
        }
        credentials = await getCredentials(record.videoId, record.uploadToken);
        record = { ...record, credentials };
        saveUploadRecord(record);
      } else {
        const sha256 = hashCache.current?.file === source ? hashCache.current.sha256
          : await fingerprintVideo(source, controller.signal, setCheckProgress);
        hashCache.current = { file: source, sha256 };
        const ownerKey = `fia-bunny-owner:${replayId}:${sha256}`;
        const owner = (uploadRecord?.sha256 === sha256 ? uploadRecord.owner : null)
          || window.sessionStorage.getItem(ownerKey) || crypto.randomUUID();
        window.sessionStorage.setItem(ownerKey, owner);
        const result = await api<UploadCredentials | { kind: "existing" | "processing"; video: BunnyVideo }>(`/api/admin/training-replays/${encodeURIComponent(replayId)}/bunny-upload`, {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: title.trim(),
            ...(collectionId !== "all" ? { collectionId } : {}),
            filetype: file.type || `video/${file.name.split(".").pop()?.toLowerCase() || "mp4"}`,
            size: source.size, sha256, owner, ...(reviewedVideoIds ? { reviewedVideoIds } : {}),
          }),
        });
        setReview(null);
        if (result.kind === "existing" || result.kind === "processing") {
          queryClient.setQueryData(["/api/admin/bunny/videos", result.video.guid], result.video);
          setUploadingVideoId(result.video.guid);
          setUploadPhase(result.kind === "existing" ? "ready" : "encoding");
          setReuseNotice(result.kind === "existing" ? "This exact file is already in Bunny. No file was uploaded again. Choose Use this video."
            : "This file is already processing in Bunny. No second video was created.");
          return;
        }
        const created = result as UploadCredentials;
        record = {
          sha256, owner, uploadUrl: created.uploadUrl,
          replayId,
          videoId: created.videoId,
          uploadToken: created.uploadToken,
          fingerprint: fileFingerprint(file),
          title: title.trim(),
          filetype: file.type || `video/${file.name.split(".").pop()?.toLowerCase() || "mp4"}`,
          size: file.size,
          ...(collectionId !== "all" ? { collectionId } : {}),
          credentials: created,
        };
        credentials = created;
        saveUploadRecord(record);
        setUploadingVideoId(record.videoId);
        void queryClient.invalidateQueries({ queryKey: ["/api/admin/bunny/videos"] });
      }
      beginTusUpload(source, record, credentials, true);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      const details = error as { code?: string; videos?: Array<{ id: string; title: string }>; total?: number };
      if (details.code === "BUNNY_REVIEW_REQUIRED" && details.videos) {
        setReview({ videos: details.videos, total: details.total || details.videos.length }); setReviewConfirmed(false);
      }
      setUploadPhase("error");
      setUploadError(error instanceof Error ? error.message : "Couldn’t prepare the upload.");
    } finally { preparingRef.current = false; setPreparing(false); checkAbort.current = null; }
  }

  async function selectVideo(video: BunnyVideo) {
    if (video.status !== 4) return;
    setDetailsError("");
    try {
      const detailed = await api<BunnyVideo>(`/api/admin/bunny/videos/${encodeURIComponent(video.guid)}`);
      if (detailed.status !== 4) {
        setDetailsError("This video is still processing. Choose a finished video to continue.");
        void queryClient.invalidateQueries({ queryKey: ["/api/admin/bunny/videos"] });
        return;
      }
      setSelectedVideo(detailed);
    } catch (error) {
      setDetailsError(error instanceof Error ? error.message : "Couldn’t load this video’s details.");
    }
  }

  function chooseFile(nextFile: File | undefined) {
    if (preparingRef.current) return;
    setReview(null); setReviewConfirmed(false); setReuseNotice("");
    setFileError("");
    if (!nextFile) return;
    if (!fileTypeAllowed(nextFile)) {
      setFileError("Choose a video file: MP4, MOV, MKV, WebM, M4V or AVI.");
      return;
    }
    if (nextFile.size > MAX_FILE_SIZE) {
      setFileError("This file is larger than the 20 GiB upload limit.");
      return;
    }
    setFile(nextFile);
    setTitle(nextFile.name.replace(/\.[^.]+$/, ""));
    setUploadProgress(0);
    setUploadError("");
    if (uploadRecord?.fingerprint === fileFingerprint(nextFile) && uploadPhase !== "failed") {
      setUploadingVideoId(uploadRecord.videoId);
      setUploadPhase("paused");
    } else {
      setUploadingVideoId(null);
      setUploadPhase("idle");
    }
  }

  function pauseUpload(closeAfter = false) {
    if (uploadRef.current) void uploadRef.current.abort(false);
    activeRef.current = false;
    uploadRef.current = null;
    setUploadPhase("paused");
    if (closeAfter) {
      setClosePrompt(false);
      setOpen(false);
    }
  }

  function cancelUpload() {
    if (uploadRef.current) void uploadRef.current.abort(true);
    activeRef.current = false;
    uploadRef.current = null;
    window.localStorage.removeItem(recordKey(replayId));
    setUploadRecord(null);
    setUploadingVideoId(null);
    setUploadProgress(0);
    setUploadPhase("idle");
    setUploadError("");
    toast({
      title: "Upload cancelled",
      description: "Resume data was cleared. If Bunny created an unfinished video, it may need cleanup in Vault Manager.",
    });
  }

  function requestClose(nextOpen: boolean) {
    if (!nextOpen && preparingRef.current) checkAbort.current?.abort();
    if (nextOpen) {
      setOpen(true);
      return;
    }
    if (activeUpload) {
      setClosePrompt(true);
      return;
    }
    setOpen(false);
    setClosePrompt(false);
  }

  function useSelectedVideo(video: BunnyVideo) {
    if (video.status !== 4) return;
    onSelect(video);
    setSelectedVideo(null);
    setOpen(false);
    toast({ title: "Video selected", description: "Selected video will be saved to this replay." });
  }

  function useUploadedVideo() {
    if (!uploadingVideo || uploadingVideo.status !== 4) return;
    useSelectedVideo(uploadingVideo);
  }

  const queryError = videosQuery.error instanceof Error ? videosQuery.error.message : "";
  const configError = configQuery.error instanceof Error ? configQuery.error.message : "";
  const loadingCollections = configQuery.data?.configured && collectionsQuery.isLoading;

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)} className="gap-2">
        <Film className="h-4 w-4" /> Choose Bunny video
      </Button>
      <Dialog open={open} onOpenChange={requestClose}>
        <DialogContent className="flex max-h-[92dvh] w-[min(960px,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden p-0 sm:rounded-xl">
          <DialogHeader className="border-b px-5 py-4 text-left sm:px-6">
            <div className="flex items-start gap-3 pr-8">
              <div className="mt-0.5 rounded-lg bg-primary/10 p-2 text-primary"><Film className="h-5 w-5" /></div>
              <div>
                <DialogTitle>Choose a replay video</DialogTitle>
                <DialogDescription className="mt-1">Pick a finished library video, or upload a new training replay.</DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {configQuery.isLoading ? (
              <div className="space-y-4 p-6" aria-label="Loading Bunny Stream configuration">
                <div className="h-10 animate-pulse rounded-md bg-muted" />
                <div className="h-36 animate-pulse rounded-lg bg-muted" />
                <div className="h-36 animate-pulse rounded-lg bg-muted" />
              </div>
            ) : configError ? (
              <div className="p-6">
                <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
                  <p className="flex items-center gap-2 font-medium text-destructive"><AlertCircle className="h-4 w-4" />Couldn’t check Bunny Stream setup</p>
                  <p className="mt-2 text-sm text-muted-foreground">{configError}</p>
                  <Button type="button" variant="outline" size="sm" className="mt-3 gap-2" onClick={() => void configQuery.refetch()}><RefreshCw className="h-4 w-4" /> Try again</Button>
                </div>
              </div>
            ) : configQuery.data && !configQuery.data.configured ? (
              <div className="p-5 sm:p-7">
                <div className="rounded-xl border border-amber-300/70 bg-amber-50/70 p-5 text-amber-950 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
                  <p className="flex items-center gap-2 font-semibold"><AlertCircle className="h-5 w-5" />Bunny Stream isn’t configured</p>
                  <p className="mt-2 text-sm leading-6">Add the required values to project Secrets, then reload this picker:</p>
                  <ul className="mt-3 space-y-1.5 font-mono text-sm">
                    <li>BUNNY_STREAM_API_KEY</li>
                    <li>BUNNY_STREAM_LIBRARY_ID</li>
                  </ul>
                  {configQuery.data.missing.length > 0 && <p className="mt-3 text-xs opacity-80">Still missing: {configQuery.data.missing.join(", ")}</p>}
                  <p className="mt-4 border-t border-current/15 pt-3 text-sm leading-6">Keep the original video files for backup. Optional: set BUNNY_STREAM_TOKEN_KEY when using signed embeds.</p>
                  <Button type="button" variant="outline" size="sm" className="mt-4 gap-2" onClick={() => void configQuery.refetch()}><RefreshCw className="h-4 w-4" /> Check setup again</Button>
                </div>
              </div>
            ) : (
              <div className="grid min-h-[34rem] md:grid-cols-[minmax(0,1fr)_minmax(300px,0.82fr)]">
                <section className="border-b p-4 sm:p-5 md:border-b-0 md:border-r">
                  <div className="mb-4 flex items-center justify-between gap-3">
                    <div>
                      <h3 className="font-semibold">Video library</h3>
                      <p className="text-xs text-muted-foreground">Only finished videos can be selected.</p>
                    </div>
                    <Button type="button" variant="ghost" size="sm" className="gap-1.5" onClick={() => setShowCollectionForm((shown) => !shown)}>
                      <FolderPlus className="h-4 w-4" /> Collection
                    </Button>
                  </div>
                  {showCollectionForm && (
                    <form className="mb-4 flex gap-2" onSubmit={(event) => { event.preventDefault(); if (newCollectionName.trim()) createCollectionMutation.mutate(newCollectionName.trim()); }}>
                      <Input aria-label="New collection name" placeholder="Collection name" value={newCollectionName} onChange={(event) => setNewCollectionName(event.target.value)} maxLength={120} />
                      <Button type="submit" disabled={!newCollectionName.trim() || createCollectionMutation.isPending}>{createCollectionMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create"}</Button>
                    </form>
                  )}
                  {createCollectionMutation.isError && <p className="mb-3 text-sm text-destructive">{createCollectionMutation.error.message}</p>}
                  <div className="grid gap-2 sm:grid-cols-[minmax(130px,0.8fr)_minmax(160px,1.2fr)]">
                    <Select value={collectionId} onValueChange={(value) => { setCollectionId(value); setPage(1); }}>
                      <SelectTrigger aria-label="Filter by collection"><SelectValue placeholder="All collections" /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All collections</SelectItem>
                        {collections.map((collection) => <SelectItem key={collection.guid} value={collection.guid}>{collection.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                      <Input aria-label="Search videos" className="pl-9" placeholder="Search videos" value={search} onChange={(event) => setSearch(event.target.value)} />
                    </div>
                  </div>
                  {loadingCollections && <p className="mt-2 text-xs text-muted-foreground">Loading all collections…</p>}
                  {collectionsQuery.isError && <div className="mt-3 rounded-md border border-destructive/30 p-3 text-sm text-destructive">Couldn’t load collections. <button type="button" className="underline" onClick={() => void collectionsQuery.refetch()}>Retry</button></div>}
                  {detailsError && <p role="alert" className="mt-3 text-sm text-destructive">{detailsError}</p>}
                  <div className="mt-4 min-h-[18rem] space-y-2">
                    {videosQuery.isLoading ? (
                      Array.from({ length: 4 }, (_, index) => <div key={index} className="flex gap-3 rounded-lg border p-2.5"><div className="h-14 w-24 animate-pulse rounded bg-muted" /><div className="flex-1 space-y-2 py-1"><div className="h-3 w-3/4 animate-pulse rounded bg-muted" /><div className="h-3 w-1/3 animate-pulse rounded bg-muted" /></div></div>)
                    ) : queryError ? (
                      <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
                        <p className="text-destructive">Couldn’t load videos: {queryError}</p>
                        <Button type="button" variant="outline" size="sm" className="mt-3 gap-2" onClick={() => void videosQuery.refetch()}><RefreshCw className="h-3.5 w-3.5" /> Retry</Button>
                      </div>
                    ) : videos.length === 0 ? (
                      <div className="flex min-h-52 flex-col items-center justify-center rounded-lg border border-dashed bg-muted/20 px-5 text-center">
                        <Film className="mb-3 h-7 w-7 text-muted-foreground/70" />
                        <p className="font-medium">No videos found</p>
                        <p className="mt-1 max-w-xs text-sm text-muted-foreground">{debouncedSearch ? "Try a different search, or clear the filter." : "Upload a training video or choose another collection."}</p>
                      </div>
                    ) : videos.map((video) => {
                      const active = selectedVideo?.guid === video.guid;
                      return (
                        <button key={video.guid} type="button" onClick={() => void selectVideo(video)} disabled={video.status !== 4} className={`flex w-full items-center gap-3 rounded-lg border p-2 text-left transition-colors ${active ? "border-primary bg-primary/5 ring-1 ring-primary/20" : "hover:bg-muted/50"} ${video.status !== 4 ? "cursor-not-allowed opacity-70" : ""}`}>
                          <div className="relative h-14 w-24 shrink-0 overflow-hidden rounded bg-muted">
                            {video.thumbnailUrl ? <img src={video.thumbnailUrl} alt="" className="h-full w-full object-cover" loading="lazy" /> : <div className="flex h-full items-center justify-center text-muted-foreground"><Film className="h-5 w-5" /></div>}
                            {active && <span className="absolute inset-0 flex items-center justify-center bg-primary/20 text-primary"><Check className="h-5 w-5" /></span>}
                          </div>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">{video.title}</span>
                            <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                              <Badge variant={video.status === 4 ? "secondary" : "outline"} className="h-5 px-1.5 text-[10px]">{statusLabel(video.status)}</Badge>
                              <span>{formatDuration(video.durationMinutes)}</span>
                            </span>
                          </span>
                          {video.status === 4 && <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
                        </button>
                      );
                    })}
                  </div>
                  <div className="mt-4 flex items-center justify-between border-t pt-3">
                    <span className="text-xs text-muted-foreground">Page {page}</span>
                    <div className="flex gap-2">
                      <Button type="button" variant="outline" size="sm" disabled={page <= 1 || videosQuery.isFetching} onClick={() => setPage((current) => current - 1)}><ChevronLeft className="h-4 w-4" /> Previous</Button>
                      <Button type="button" variant="outline" size="sm" disabled={!videosQuery.data?.hasMore || videosQuery.isFetching} onClick={() => setPage((current) => current + 1)}>Next <ChevronRight className="h-4 w-4" /></Button>
                    </div>
                  </div>
                </section>
                <section className="p-4 sm:p-5">
                  <div className="mb-4">
                    <h3 className="font-semibold">Upload a replay</h3>
                    <p className="text-xs text-muted-foreground">Uploads are private to your Bunny library until selected and saved.</p>
                  </div>
                  {uploadingVideoId && uploadVideoQuery.isError && (
                    <div role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
                      <p className="font-medium text-destructive">Couldn’t check this upload’s status.</p>
                      <p className="mt-1 text-muted-foreground">{uploadVideoQuery.error instanceof Error ? uploadVideoQuery.error.message : "The status request failed."}</p>
                      <Button type="button" variant="outline" size="sm" className="mt-2 gap-2" onClick={() => void uploadVideoQuery.refetch()}><RefreshCw className="h-3.5 w-3.5" /> Check status again</Button>
                    </div>
                  )}
                  {uploadingVideo && (
                    <div className="mb-4 overflow-hidden rounded-lg border bg-muted/20">
                      <div className="flex items-start justify-between gap-2 p-3">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium">{uploadingVideo.title}</p>
                          <p className="mt-1 text-xs text-muted-foreground">{uploadPhase === "ready" ? "Encoding complete" : uploadPhase === "encoding" ? "Bunny is encoding this video" : statusLabel(uploadingVideo.status)}</p>
                        </div>
                        <Badge variant={uploadingVideo.status === 4 ? "secondary" : "outline"}>{statusLabel(uploadingVideo.status)}</Badge>
                      </div>
                      {uploadingVideo.thumbnailUrl && <img src={uploadingVideo.thumbnailUrl} alt="" className="aspect-video w-full object-cover" />}
                      {uploadingVideo.status === 4 && <Button type="button" className="m-3 mt-0 w-[calc(100%-1.5rem)] gap-2" onClick={useUploadedVideo}><Check className="h-4 w-4" /> Use this video</Button>}
                      {[5, 6].includes(uploadingVideo.status) && (
                        <div className="border-t border-destructive/20 bg-destructive/5 px-3 py-3">
                          <p className="text-sm font-medium text-destructive">{uploadingVideo.status === 5 ? "Bunny processing failed." : "Bunny reports that this upload failed."}</p>
                          <p className="mt-1 text-xs text-muted-foreground">This video can’t be resumed or selected. Start a new upload to create a fresh Bunny video.</p>
                          <Button type="button" variant="outline" size="sm" className="mt-2 gap-2" onClick={() => void uploadVideoQuery.refetch()}><RefreshCw className="h-3.5 w-3.5" /> Check status again</Button>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="space-y-4">
                    <div className="space-y-2">
                      <Label htmlFor="bunny-video-file">Video file</Label>
                      <Input id="bunny-video-file" type="file" accept="video/*,.mp4,.mov,.mkv,.webm,.m4v,.avi" disabled={activeUpload || preparing} onChange={(event) => chooseFile(event.target.files?.[0])} />
                      <p className="text-xs text-muted-foreground">Video formats up to 20 GiB. Keep your original file for fallback and transcript work.</p>
                      {file && <p className="text-xs text-muted-foreground">{file.name} · {formatBytes(file.size)}</p>}
                      {fileError && <p role="alert" className="text-sm text-destructive">{fileError}</p>}
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="bunny-video-title">Video title</Label>
                      <Input id="bunny-video-title" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={180} placeholder="Replay title" disabled={activeUpload || preparing} />
                    </div>
                    <div className="space-y-2">
                      <Label>Destination collection</Label>
                      <Select value={collectionId} onValueChange={setCollectionId} disabled={activeUpload || preparing}>
                        <SelectTrigger aria-label="Upload destination collection"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">Unassigned</SelectItem>
                          {collections.map((collection) => <SelectItem key={collection.guid} value={collection.guid}>{collection.name}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                    {activeUpload && (
                      <div className="rounded-lg border bg-muted/20 p-3">
                        <div className="mb-2 flex items-center justify-between text-sm"><span>Uploading</span><span className="font-medium tabular-nums">{uploadProgress}%</span></div>
                        <div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${uploadProgress}%` }} /></div>
                        <p className="mt-2 text-xs text-muted-foreground">You can pause and resume this upload later on this device.</p>
                      </div>
                    )}
                    {uploadError && <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{uploadError}</div>}
                    {preparing && <p role="status" className="flex items-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" />Checking file and Bunny for duplicates — {checkProgress}% <Button size="sm" variant="ghost" onClick={() => checkAbort.current?.abort()}>Cancel check</Button></p>}
                    {reuseNotice && <p role="status" className="rounded-md border p-3 text-sm">{reuseNotice}</p>}
                    {review && <div className="space-y-3 rounded-md border border-amber-500 p-3 text-sm">
                      <p>Automatic matching cannot verify {review.total} older recording(s) yet. Run <strong>Bunny duplicate checks</strong> in Vault Manager first. If Bunny has no retained original, manually check the recordings listed below.</p>
                      <ul className="max-h-40 overflow-y-auto list-disc pl-5">{review.videos.map(video => <li key={video.id}>{video.title}</li>)}</ul>
                      {review.total <= review.videos.length && <><label className="flex items-start gap-2"><input type="checkbox" checked={reviewConfirmed} onChange={event => setReviewConfirmed(event.target.checked)} />I checked these recordings and this file is different. I understand automatic matching cannot verify them.</label>
                      <Button type="button" variant="outline" disabled={!reviewConfirmed || preparing} onClick={() => void startUpload(false, review.videos.map(video => video.id))}>Continue after manual review</Button></>}
                    </div>}
                    {uploadPhase === "paused" && file && uploadRecord?.fingerprint === fileFingerprint(file) && <p className="rounded-md border border-amber-300/70 bg-amber-50/60 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">A resumable upload for this exact file was found. Resume uses the same Bunny video.</p>}
                    {uploadPhase === "ready" && <p className="rounded-md border border-emerald-300/70 bg-emerald-50/60 p-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-100">Ready in Bunny. Select “Use this video.” The selected video will be saved to this replay.</p>}
                    {uploadPhase === "failed" && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">This Bunny video failed and won’t be retried or reused. Start a new upload to create another video.</p>}
                    <div className="flex flex-wrap gap-2">
                      {preparing || review ? null : activeUpload ? (
                        <>
                          <Button type="button" variant="outline" className="gap-2" onClick={() => pauseUpload()}><Pause className="h-4 w-4" /> Pause</Button>
                          <Button type="button" variant="ghost" className="gap-2 text-destructive hover:text-destructive" onClick={cancelUpload}><X className="h-4 w-4" /> Cancel upload</Button>
                        </>
                      ) : uploadPhase === "paused" ? (
                        <>
                          <Button type="button" className="gap-2" disabled={!file || !title.trim()} onClick={() => void startUpload(true)}><Play className="h-4 w-4" /> Resume upload</Button>
                          <Button type="button" variant="ghost" className="gap-2 text-destructive hover:text-destructive" onClick={cancelUpload}><X className="h-4 w-4" /> Cancel</Button>
                        </>
                      ) : uploadPhase === "failed" ? (
                        <Button type="button" className="gap-2" disabled={!file || !title.trim()} onClick={() => void startUpload(false)}><UploadCloud className="h-4 w-4" /> Start a new upload</Button>
                      ) : uploadPhase === "error" && uploadRecord?.fingerprint === (file ? fileFingerprint(file) : "") ? (
                        <Button type="button" className="gap-2" disabled={!file} onClick={() => void startUpload(true)}><RefreshCw className="h-4 w-4" /> Retry upload</Button>
                      ) : (
                        <Button type="button" className="gap-2" disabled={!canStartUpload} onClick={() => void startUpload(false)}><UploadCloud className="h-4 w-4" /> Start upload</Button>
                      )}
                      {uploadPhase === "encoding" && <span className="inline-flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Encoding usually takes a few minutes</span>}
                    </div>
                    {collectionName && <p className="text-xs text-muted-foreground">New upload will be added to {collectionName}.</p>}
                  </div>
                </section>
              </div>
            )}
          </div>
          <DialogFooter className="flex-row items-center justify-between border-t px-5 py-3 sm:px-6">
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {closePrompt ? "Pause this upload before closing so it can resume later." : activeUpload ? "Closing is disabled while bytes are transferring." : "Selected video will be saved to this replay."}
            </span>
            {selectedIsReady ? (
              <Button type="button" className="shrink-0 gap-2" onClick={() => useSelectedVideo(selectedVideo!)}><Check className="h-4 w-4" /> Use video</Button>
            ) : closePrompt ? (
              <div className="flex shrink-0 gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setClosePrompt(false)}>Keep open</Button>
                <Button type="button" variant="destructive" size="sm" className="gap-1.5" onClick={() => pauseUpload(true)}><Pause className="h-3.5 w-3.5" /> Pause & close</Button>
              </div>
            ) : (
              <Button type="button" variant="outline" className="shrink-0 gap-2" disabled={activeUpload} onClick={() => requestClose(false)}><X className="h-4 w-4" /> Close</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

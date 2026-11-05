import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useParams } from "wouter";
import Player from "@vimeo/player";
import { BunnyVideoPlayer, type BunnyPlayerHandle } from "@/components/bunny-video-player";
import { parseBunnyVideoUrl } from "@shared/bunny-video";
import DOMPurify from "dompurify";
import { ArrowLeft, CheckCircle2, ChevronDown, Clock, CornerDownRight, ExternalLink, FileText, Loader2, MessageCircle, Play, Send, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { TrainingResourceIcon } from "@/components/training-resource-icon";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { formatTranscriptParagraphs } from "@shared/transcript-format";

type Resource = { id: string; name: string; url: string; subtitle?: string | null; kind?: string };
type Chapter = { startSeconds: number; title: string };
type Cue = { startSeconds: number; text: string };
type ReplayComment = {
  id: string;
  replayId: string;
  userId: string;
  parentCommentId?: string | null;
  body: string;
  authorName: string;
  authorAvatarUrl?: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
  canEdit?: boolean;
};
type Replay = {
  id: string;
  title: string;
  description?: string | null;
  category?: string | null;
  durationMinutes?: number | null;
  videoUrl?: string | null;
  content?: string | null;
  resources?: Resource[];
  hasTranscript?: boolean;
  transcriptChapters?: Chapter[];
  comments?: ReplayComment[];
  completed?: boolean;
  completedAt?: string | null;
};

async function api(url: string, init?: RequestInit) {
  const response = await fetch(url, { credentials: "include", ...init });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(payload?.message || "This replay is not available.");
  }
  return response.json();
}

function safeHref(url: string) {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "https:" || protocol === "http:" ? url : "#";
  } catch {
    return "#";
  }
}

function formatTimestamp(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remaining = String(total % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${remaining}`
    : `${minutes}:${remaining}`;
}

function formatCommentDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  }).format(date);
}

function getEmbedUrl(videoUrl?: string | null, startSeconds = 0) {
  if (!videoUrl) return null;
  const shouldAutoplay = startSeconds > 0;
  try {
    const url = new URL(videoUrl);
    if (url.hostname.includes("vimeo.com")) {
      const videoId = url.pathname.match(/(?:^|\/)(?:video\/)?(\d+)(?:\/|$)/)?.[1];
      if (!videoId) return null;
      const params = new URLSearchParams(url.search);
      params.set("api", "1");
      if (shouldAutoplay) {
        params.set("autoplay", "1");
        params.set("muted", "1");
      }
      return `https://player.vimeo.com/video/${videoId}?${params.toString()}`;
    }
    if (url.hostname.includes("youtube.com")) {
      const videoId = url.searchParams.get("v");
      return videoId
        ? `https://www.youtube.com/embed/${videoId}?start=${Math.floor(startSeconds)}&enablejsapi=1&autoplay=${shouldAutoplay ? 1 : 0}&mute=${shouldAutoplay ? 1 : 0}`
        : null;
    }
    if (url.hostname.includes("youtu.be")) {
      const videoId = url.pathname.split("/").filter(Boolean)[0];
      return videoId
        ? `https://www.youtube.com/embed/${videoId}?start=${Math.floor(startSeconds)}&enablejsapi=1&autoplay=${shouldAutoplay ? 1 : 0}&mute=${shouldAutoplay ? 1 : 0}`
        : null;
    }
    if (url.hostname.includes("wistia.com") || url.hostname.includes("wi.st")) {
      const videoId = url.pathname.split("/").filter(Boolean).pop();
      return videoId
        ? `https://fast.wistia.net/embed/iframe/${videoId}?time=${Math.floor(startSeconds)}&autoPlay=${shouldAutoplay ? "true" : "false"}&muted=${shouldAutoplay ? "true" : "false"}`
        : null;
    }
    return null;
  } catch {
    return null;
  }
}

const replayContentSanitizeOptions = {
  ALLOWED_TAGS: ["p", "br", "b", "i", "em", "strong", "ul", "ol", "li", "a", "h1", "h2", "h3", "h4", "blockquote", "code", "pre", "hr", "img", "span"],
  ALLOWED_ATTR: ["href", "target", "rel", "src", "alt", "class", "style"],
  ALLOW_DATA_ATTR: false,
  FORCE_BODY: true,
};

function sanitizeReplayContent(content?: string | null) {
  return content ? DOMPurify.sanitize(content, replayContentSanitizeOptions) : "";
}

function hasReplayContent(content: string) {
  const text = content
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|#160);/gi, " ")
    .trim();
  return Boolean(text || /<(?:img|hr)\b/i.test(content));
}

export default function TrainingReplayPage() {
  const { slug } = useParams<{ slug: string }>();
  const [, go] = useLocation();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: replay, isLoading, isError } = useQuery<Replay>({
    queryKey: ["/api/training/replays", slug],
    queryFn: () => api(`/api/training/replays/${slug}`),
    staleTime: 60_000,
    gcTime: 10 * 60_000,
    refetchOnWindowFocus: false,
  });
  const transcriptQueryKey = ["/api/training/replays", slug, "transcript"] as const;
  const [commentBody, setCommentBody] = useState("");
  const [replyingTo, setReplyingTo] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState("");
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const completionMutation = useMutation({
    mutationFn: (completed: boolean) => api(`/api/training/replays/${slug}/progress`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ completed }),
    }),
    onMutate: async (completed: boolean) => {
      await queryClient.cancelQueries({ queryKey: ["/api/training/replays", slug] });
      const previous = queryClient.getQueryData<Replay>(["/api/training/replays", slug]);
      queryClient.setQueryData<Replay>(["/api/training/replays", slug], (current) =>
        current ? { ...current, completed, completedAt: completed ? new Date().toISOString() : null } : current,
      );
      return { previous };
    },
    onError: (error: Error, _completed, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["/api/training/replays", slug], context.previous);
      }
      toast({ title: "Couldn’t update completion", description: error.message, variant: "destructive" });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/training/replays", slug] });
      void queryClient.invalidateQueries({ queryKey: ["/api/training/library"] });
    },
  });
  const commentMutation = useMutation({
    mutationFn: (input: { body: string; parentCommentId?: string | null }): Promise<ReplayComment> => api(`/api/training/replays/${slug}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
    onSuccess: (comment, input) => {
      queryClient.setQueryData<Replay>(["/api/training/replays", slug], (current) =>
        current ? { ...current, comments: [...(current.comments || []), comment] } : current,
      );
      if (input.parentCommentId) {
        setReplyBody("");
        setReplyingTo(null);
      } else {
        setCommentBody("");
      }
    },
    onError: (error: Error) => {
      toast({ title: "Couldn’t post comment", description: error.message, variant: "destructive" });
    },
  });
  const editCommentMutation = useMutation({
    mutationFn: (input: { commentId: string; body: string }): Promise<ReplayComment> =>
      api(`/api/training/replays/${slug}/comments/${input.commentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: input.body }),
      }),
    onSuccess: (comment) => {
      queryClient.setQueryData<Replay>(["/api/training/replays", slug], (current) =>
        current
          ? { ...current, comments: (current.comments || []).map((item) => item.id === comment.id ? comment : item) }
          : current,
      );
      setEditingCommentId(null);
      setEditBody("");
    },
    onError: (error: Error) => {
      toast({ title: "Couldn’t edit comment", description: error.message, variant: "destructive" });
    },
  });
  const deleteCommentMutation = useMutation({
    mutationFn: (commentId: string): Promise<{ comments: ReplayComment[] }> =>
      api(`/api/training/replays/${slug}/comments/${commentId}`, { method: "DELETE" }),
    onSuccess: ({ comments }) => {
      queryClient.setQueryData<Replay>(["/api/training/replays", slug], (current) =>
        current ? { ...current, comments } : current,
      );
      setConfirmDeleteId(null);
      setEditingCommentId(null);
      setReplyingTo(null);
    },
    onError: (error: Error) => {
      toast({ title: "Couldn’t delete comment", description: error.message, variant: "destructive" });
    },
  });
  const openedFromTranscriptSearch = new URLSearchParams(window.location.search).get("fromTranscriptSearch") === "1";
  const [transcriptOpen, setTranscriptOpen] = useState(openedFromTranscriptSearch);
  const [transcriptTab, setTranscriptTab] = useState<"chapters" | "transcript">(openedFromTranscriptSearch ? "transcript" : "chapters");
  const [videoCurrentTime, setVideoCurrentTime] = useState(0);
  const vimeoPlayerRef = useRef<HTMLIFrameElement>(null);
  const vimeoPlayerApiRef = useRef<Player | null>(null);
  const bunnyPlayerRef = useRef<BunnyPlayerHandle>(null);
  const transcriptScrollContainerRef = useRef<HTMLDivElement>(null);
  const activeTranscriptWordRef = useRef<HTMLSpanElement>(null);
  const lastScrolledWordRef = useRef<number | null>(null);
  const transcriptTrackingActiveRef = useRef(false);
  const { data: transcript, isLoading: isTranscriptLoading } = useQuery<{
    transcriptText: string | null;
    transcriptCues: Cue[];
  }>({
    queryKey: transcriptQueryKey,
    queryFn: () => api(`/api/training/replays/${slug}/transcript`),
    enabled: Boolean(slug && replay?.hasTranscript && transcriptOpen),
    staleTime: 5 * 60_000,
    gcTime: 15 * 60_000,
    refetchOnWindowFocus: false,
  });

  const initialTime = Math.max(0, Number(new URLSearchParams(window.location.search).get("t")) || 0);
  const embedUrl = getEmbedUrl(replay?.videoUrl, initialTime);
  const isVimeoReplay = Boolean(replay?.videoUrl?.includes("vimeo.com"));
  const isBunnyReplay = Boolean(parseBunnyVideoUrl(replay?.videoUrl));
  const isDirectVideo = Boolean(replay?.videoUrl && !embedUrl && /\.(?:mp4|webm|ogg)(?:$|[?#])/i.test(replay.videoUrl));
  const directVideoRef = useRef<HTMLVideoElement>(null);
  const chapters = useMemo(() => replay?.transcriptChapters ?? [], [replay?.transcriptChapters]);
  const transcriptCues = useMemo(() => transcript?.transcriptCues ?? [], [transcript?.transcriptCues]);
  const hasTranscript = Boolean(replay?.hasTranscript);
  const transcriptText = useMemo(
    () => transcript?.transcriptText && transcriptOpen
      ? formatTranscriptParagraphs(transcript.transcriptText)
      : "",
    [transcript?.transcriptText, transcriptOpen],
  );
  const sanitizedReplayContent = useMemo(() => sanitizeReplayContent(replay?.content), [replay?.content]);
  const showReplayContent = useMemo(() => hasReplayContent(sanitizedReplayContent), [sanitizedReplayContent]);
  const { transcriptTokens, transcriptTokenWordIndexes, cueWordOffsets } = useMemo(() => {
    if (!transcriptOpen || transcriptTab !== "transcript") {
      return { transcriptTokens: [] as string[], transcriptTokenWordIndexes: [] as number[], cueWordOffsets: [] as number[] };
    }
    const tokens = transcriptText.split(/(\s+)/);
    let wordCount = 0;
    const wordIndexes = tokens.map((token) => {
      if (!token || /^\s+$/.test(token)) return -1;
      return wordCount++;
    });
    let cueWordCount = 0;
    const offsets = transcriptCues.map((cue) => {
      const offset = cueWordCount;
      cueWordCount += cue.text.trim().split(/\s+/).filter(Boolean).length;
      return offset;
    });
    return { transcriptTokens: tokens, transcriptTokenWordIndexes: wordIndexes, cueWordOffsets: offsets };
  }, [transcriptCues, transcriptOpen, transcriptTab, transcriptText]);
  const activeCueIndex = useMemo(() => {
    if (!transcriptOpen || transcriptTab !== "transcript" || transcriptCues.length === 0) return -1;
    let low = 0;
    let high = transcriptCues.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (transcriptCues[middle].startSeconds <= videoCurrentTime) low = middle + 1;
      else high = middle - 1;
    }
    if (high < 0) return -1;
    const cueEnd = transcriptCues[high + 1]?.startSeconds ?? transcriptCues[high].startSeconds + 8;
    return videoCurrentTime < cueEnd ? high : -1;
  }, [transcriptCues, transcriptOpen, transcriptTab, videoCurrentTime]);
  const activeCue = activeCueIndex >= 0 ? transcriptCues[activeCueIndex] : null;
  const activeCueEnd = activeCueIndex >= 0
    ? (transcriptCues[activeCueIndex + 1]?.startSeconds ?? activeCue!.startSeconds + 8)
    : 0;
  const activeCueWords = activeCue?.text.trim().split(/\s+/).filter(Boolean) ?? [];
  const activeWordInCue = activeCue
    ? Math.min(
        activeCueWords.length - 1,
        Math.floor(
          Math.min(
            0.999,
            Math.max(
              0,
              (videoCurrentTime - activeCue.startSeconds)
                / Math.max(0.1, activeCueEnd - activeCue.startSeconds),
            ),
          ) * activeCueWords.length,
        ),
      )
    : -1;
  const activeWordIndex = activeCue
    ? (cueWordOffsets[activeCueIndex] ?? 0) + activeWordInCue
    : -1;

  transcriptTrackingActiveRef.current = transcriptOpen && transcriptTab === "transcript";

  useEffect(() => {
    const iframe = vimeoPlayerRef.current;
    if (!iframe || !isVimeoReplay || !embedUrl) return;
    const player = new Player(iframe);
    const update = ({ seconds }: { seconds: number }) => {
      if (transcriptTrackingActiveRef.current) setVideoCurrentTime(seconds);
    };
    vimeoPlayerApiRef.current = player;
    player.on("timeupdate", update);
    if (Number.isFinite(initialTime) && initialTime > 0) {
      void (async () => {
        await player.setCurrentTime(initialTime);
        try {
          await player.play();
        } catch {
          try {
            await player.setVolume(0);
            await player.play();
          } catch {
            // The player remains ready for a manual play if the browser blocks autoplay.
          }
        }
      })();
    }
    return () => {
      player.off("timeupdate", update);
      if (vimeoPlayerApiRef.current === player) vimeoPlayerApiRef.current = null;
    };
  }, [embedUrl, initialTime, isVimeoReplay]);

  useEffect(() => {
    const video = directVideoRef.current;
    if (!video || !isDirectVideo || initialTime <= 0) return;
    const seek = () => {
      video.currentTime = initialTime;
      void video.play().catch(async () => {
        video.muted = true;
        await video.play().catch(() => undefined);
      });
    };
    if (video.readyState >= 1) seek();
    else video.addEventListener("loadedmetadata", seek, { once: true });
    return () => video.removeEventListener("loadedmetadata", seek);
  }, [initialTime, isDirectVideo, replay?.videoUrl]);

  useEffect(() => {
    if (!transcriptOpen || transcriptTab !== "transcript" || activeWordIndex < 0) return;
    if (lastScrolledWordRef.current === activeWordIndex) return;
    lastScrolledWordRef.current = activeWordIndex;
    const container = transcriptScrollContainerRef.current;
    const word = activeTranscriptWordRef.current;
    if (!container || !word) return;
    const containerRect = container.getBoundingClientRect();
    const wordRect = word.getBoundingClientRect();
    if (wordRect.top < containerRect.top || wordRect.bottom > containerRect.bottom) {
      const offset = wordRect.top - containerRect.top - (container.clientHeight - wordRect.height) / 2;
      container.scrollBy({ top: offset, behavior: "smooth" });
    }
  }, [activeWordIndex, transcriptOpen, transcriptTab]);

  useEffect(() => {
    setTranscriptOpen(openedFromTranscriptSearch);
    setTranscriptTab(openedFromTranscriptSearch ? "transcript" : "chapters");
    setVideoCurrentTime(0);
    setCommentBody("");
    setReplyingTo(null);
    setReplyBody("");
    setEditingCommentId(null);
    setEditBody("");
    setConfirmDeleteId(null);
    lastScrolledWordRef.current = null;
  }, [openedFromTranscriptSearch, slug]);

  useEffect(() => {
    if (!slug || !replay?.hasTranscript) return;
    const timer = window.setTimeout(() => {
      void queryClient.prefetchQuery({
        queryKey: transcriptQueryKey,
        queryFn: () => api(`/api/training/replays/${slug}/transcript`),
        staleTime: 5 * 60_000,
      });
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, [queryClient, replay?.hasTranscript, slug]);

  const seekToChapter = (seconds: number) => {
    if (isBunnyReplay) {
      bunnyPlayerRef.current?.seek(seconds);
      setVideoCurrentTime(seconds);
    } else if (isVimeoReplay) {
      void vimeoPlayerApiRef.current?.setCurrentTime(seconds);
    } else if (isDirectVideo && directVideoRef.current) {
      directVideoRef.current.currentTime = seconds;
      void directVideoRef.current.play();
    } else if (replay?.videoUrl) {
      window.location.assign(`${window.location.pathname}?t=${Math.floor(seconds)}`);
    }
    vimeoPlayerRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const commentsByParent = new Map<string, ReplayComment[]>();
  const rootComments: ReplayComment[] = [];
  for (const comment of replay?.comments ?? []) {
    if (comment.parentCommentId) {
      const children = commentsByParent.get(comment.parentCommentId) ?? [];
      children.push(comment);
      commentsByParent.set(comment.parentCommentId, children);
    } else {
      rootComments.push(comment);
    }
  }

  const renderComment = (comment: ReplayComment, depth = 0): JSX.Element => {
    const children = commentsByParent.get(comment.id) ?? [];
    const isEditing = editingCommentId === comment.id;
    const isReplying = replyingTo === comment.id;
    const isConfirmingDelete = confirmDeleteId === comment.id;
    const wasEdited = new Date(comment.updatedAt).getTime() > new Date(comment.createdAt).getTime() + 1000;

    return (
      <div key={comment.id} className={cn(depth > 0 && "relative ml-4 border-l-2 border-violet-100 pl-5 sm:ml-8")}>
        {depth > 0 && (
          <CornerDownRight
            className="absolute -left-[2px] top-5 h-5 w-5 bg-slate-50 pr-0.5 text-violet-400"
            aria-hidden="true"
          />
        )}
        <article className={cn(
          "flex gap-3 rounded-2xl border p-4 shadow-sm sm:p-5",
          depth > 0 ? "border-violet-100 bg-violet-50/40" : "border-slate-200 bg-white",
        )}>
          <Avatar className="h-10 w-10 shrink-0">
            {comment.authorAvatarUrl && <AvatarImage src={comment.authorAvatarUrl} alt="" />}
            <AvatarFallback className="bg-violet-700 text-sm font-extrabold uppercase text-white">
              {comment.authorName.trim().charAt(0) || "M"}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h3 className="font-bold text-slate-950">{comment.authorName}</h3>
              <time className="text-xs font-medium text-slate-400" dateTime={comment.createdAt}>
                {formatCommentDate(comment.createdAt)}
              </time>
            </div>

            {isEditing ? (
              <div className="mt-3">
                <Textarea
                  value={editBody}
                  onChange={(event) => setEditBody(event.target.value)}
                  maxLength={2000}
                  rows={3}
                  autoFocus
                  className="resize-y border-slate-200 bg-slate-50 text-slate-900 focus-visible:ring-violet-600"
                  disabled={editCommentMutation.isPending}
                />
                <div className="mt-2 flex justify-end gap-2">
                  <Button type="button" size="sm" variant="ghost" onClick={() => { setEditingCommentId(null); setEditBody(""); }}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="bg-violet-700 text-white hover:bg-violet-800"
                    disabled={!editBody.trim() || editCommentMutation.isPending}
                    onClick={() => editCommentMutation.mutate({ commentId: comment.id, body: editBody })}
                  >
                    {editCommentMutation.isPending && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
                    Save Edit
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-slate-700">{comment.body}</p>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    className="text-xs font-bold text-violet-700 hover:text-violet-900"
                    onClick={() => { setReplyingTo(comment.id); setReplyBody(""); setEditingCommentId(null); }}
                  >
                    Reply
                  </button>
                  {comment.canEdit && (
                    <>
                      <button
                        type="button"
                        className="text-xs font-bold text-slate-500 hover:text-slate-800"
                        onClick={() => { setEditingCommentId(comment.id); setEditBody(comment.body); setReplyingTo(null); setConfirmDeleteId(null); }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-xs font-bold text-red-600 hover:text-red-800"
                        onClick={() => { setConfirmDeleteId(comment.id); setEditingCommentId(null); setReplyingTo(null); }}
                      >
                        <Trash2 className="h-3 w-3" />
                        Delete
                      </button>
                    </>
                  )}
                  {wasEdited && <span className="text-xs text-slate-400">Edited</span>}
                </div>
              </>
            )}

            {isConfirmingDelete && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-100 bg-red-50 px-3 py-2.5">
                <span className="text-xs font-semibold text-red-800">
                  {children.length > 0
                    ? "Delete this comment and every reply in its thread?"
                    : "Delete this comment?"}
                </span>
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDeleteId(null)}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="bg-red-600 text-white hover:bg-red-700"
                    disabled={deleteCommentMutation.isPending}
                    onClick={() => deleteCommentMutation.mutate(comment.id)}
                  >
                    {deleteCommentMutation.isPending && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
                    Delete
                  </Button>
                </div>
              </div>
            )}

            {isReplying && !isEditing && (
              <div className="mt-4 rounded-xl border border-violet-100 bg-violet-50/50 p-3">
                <Textarea
                  value={replyBody}
                  onChange={(event) => setReplyBody(event.target.value)}
                  maxLength={2000}
                  rows={3}
                  autoFocus
                  placeholder={`Reply to ${comment.authorName}…`}
                  className="resize-y border-violet-100 bg-white text-slate-900 focus-visible:ring-violet-600"
                  disabled={commentMutation.isPending}
                />
                <div className="mt-2 flex justify-end gap-2">
                  <Button type="button" size="sm" variant="ghost" onClick={() => { setReplyingTo(null); setReplyBody(""); }}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="bg-violet-700 text-white hover:bg-violet-800"
                    disabled={!replyBody.trim() || commentMutation.isPending}
                    onClick={() => commentMutation.mutate({ body: replyBody, parentCommentId: comment.id })}
                  >
                    {commentMutation.isPending ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : <Send className="mr-2 h-3.5 w-3.5" />}
                    Post Reply
                  </Button>
                </div>
              </div>
            )}
          </div>
        </article>
        {children.length > 0 && (
          <div className="mt-4 space-y-4">
            {children.map((child) => renderComment(child, Math.min(depth + 1, 4)))}
          </div>
        )}
      </div>
    );
  };

  if (isLoading) {
    return (
      <main className="mx-auto max-w-[1400px] space-y-5 px-4 py-8 sm:px-8">
        <div className="h-8 w-72 animate-pulse rounded bg-muted" />
        <div className="aspect-video animate-pulse rounded-xl bg-muted" />
      </main>
    );
  }
  if (isError || !replay) {
    return (
      <main className="p-10 text-center">
        <h1 className="text-xl font-bold">Replay unavailable</h1>
        <p className="mt-2 text-muted-foreground">It may no longer be published or you may not have access.</p>
        <Button className="mt-5" onClick={() => go("/training/library")}>Back to library</Button>
      </main>
    );
  }

  return (
    <main className="min-h-[calc(100vh-3rem)] bg-slate-50">
      <div className="mx-auto max-w-[1400px] px-4 py-8 sm:px-6 sm:py-10 lg:px-8">
        <div className="mx-auto w-full max-w-[1100px]">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <Button
              type="button"
              size="lg"
              variant="outline"
              className="border-slate-200 bg-slate-100 font-bold text-slate-700 shadow-sm hover:bg-slate-200 hover:text-slate-900"
              onClick={() => go("/training/library")}
            >
              <ArrowLeft className="mr-2 h-4 w-4" />
              Training Library
            </Button>
            <Button
              type="button"
              size="lg"
              variant={replay.completed ? "default" : "outline"}
              className={cn(
                "min-w-[190px] font-bold shadow-sm",
                replay.completed && "border-emerald-700 bg-emerald-600 text-white hover:bg-emerald-700",
              )}
              disabled={completionMutation.isPending}
              onClick={() => completionMutation.mutate(!replay.completed)}
            >
              {completionMutation.isPending ? (
                <Loader2 className="mr-2 h-5 w-5 animate-spin" />
              ) : (
                <CheckCircle2 className={cn("mr-2 h-5 w-5", replay.completed && "text-white")} />
              )}
              {replay.completed ? "Training Completed" : "Mark Training Complete"}
            </Button>
          </div>

          <div className="mb-4 flex flex-wrap items-center gap-2">
            {replay.category && (
              <span className="inline-flex rounded-full border border-red-700 bg-red-600 px-2.5 py-1 text-[11px] font-extrabold uppercase tracking-wider text-white shadow-sm">
                {replay.category}
              </span>
            )}
            {replay.durationMinutes && (
              <span className="flex items-center gap-1 text-sm text-slate-500">
                <Clock className="h-4 w-4" />
                {replay.durationMinutes} min
              </span>
            )}
          </div>

          <h1 className="mb-3 text-[28px] font-bold leading-tight tracking-tight text-slate-950 sm:text-4xl">
            {replay.title}
          </h1>
          {replay.description && (
            <p className="mb-7 w-full text-base leading-7 text-slate-600 sm:text-lg">
              {replay.description}
            </p>
          )}
        </div>

        {embedUrl ? (
          <div className="mx-auto mb-8 w-full max-w-[1100px]">
            <div className="aspect-video overflow-hidden rounded-xl bg-slate-950 shadow-sm">
              <iframe
                ref={isVimeoReplay ? vimeoPlayerRef : undefined}
                src={embedUrl}
                className="h-full w-full"
                loading="eager"
                allow="autoplay; fullscreen; picture-in-picture"
                allowFullScreen
                title={replay.title}
              />
            </div>
          </div>
        ) : isBunnyReplay ? (
          <div className="mx-auto mb-8 w-full max-w-[1100px]">
            <BunnyVideoPlayer ref={bunnyPlayerRef}
              playbackEndpoint={`/api/training/replays/${slug}/bunny-playback`}
              title={replay.title} initialTime={initialTime}
              onTimeUpdate={(seconds) => {
                if (transcriptTrackingActiveRef.current) setVideoCurrentTime(seconds);
              }} />
          </div>
        ) : isDirectVideo && replay.videoUrl ? (
          <div className="mx-auto mb-8 w-full max-w-[1100px]">
            <video ref={directVideoRef} controls preload="metadata" autoPlay={initialTime > 0} playsInline className="aspect-video w-full rounded-xl bg-slate-950 shadow-sm">
              <source src={replay.videoUrl} />
            </video>
          </div>
        ) : (
          <div className="mx-auto mb-8 flex aspect-video w-full max-w-[1100px] items-center justify-center rounded-xl bg-slate-900 text-slate-300">
            <Play className="mr-2 h-5 w-5" />
            Video coming soon
          </div>
        )}

        <div className="mx-auto max-w-[780px]">
          {hasTranscript && (
            <div className="mx-auto mb-8 mt-8 w-full overflow-hidden rounded-2xl border border-blue-200 bg-gradient-to-br from-blue-50 via-white to-violet-50/70 shadow-[0_14px_36px_-24px_rgba(37,99,235,.5)]">
              <button
                type="button"
                className="flex w-full items-center justify-between gap-3 border-b border-blue-100/80 px-5 py-4 text-left transition-colors hover:bg-white/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
                onClick={() => setTranscriptOpen((open) => !open)}
                aria-expanded={transcriptOpen}
              >
                <span className="flex items-center gap-3 text-[13px] font-bold text-blue-950">
                  <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-white shadow-sm">
                    <FileText className="h-4 w-4" />
                  </span>
                  <span>
                    <span className="block">View Chapters / Transcript</span>
                    <span className="mt-0.5 block text-xs font-medium text-blue-800/70">Jump to a section or follow along with the full transcript.</span>
                  </span>
                </span>
                <ChevronDown className={cn("h-5 w-5 shrink-0 text-blue-700 transition-transform", transcriptOpen && "rotate-180")} />
              </button>

              {transcriptOpen && (
                <div className="border-t border-blue-100 bg-white">
                  <div className="flex gap-1 border-b border-blue-50 px-4 pt-3" role="tablist" aria-label="Replay transcript">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={transcriptTab === "chapters"}
                      onClick={() => setTranscriptTab("chapters")}
                      className={cn(
                        "rounded-t-md px-3 py-2 text-[12px] font-semibold transition-colors",
                        transcriptTab === "chapters"
                          ? "border border-b-blue-50 border-blue-100 bg-blue-50 text-blue-900"
                          : "text-slate-500",
                      )}
                    >
                      Chapters
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={transcriptTab === "transcript"}
                      onClick={() => setTranscriptTab("transcript")}
                      className={cn(
                        "rounded-t-md px-3 py-2 text-[12px] font-semibold transition-colors",
                        transcriptTab === "transcript"
                          ? "border border-b-blue-50 border-blue-100 bg-blue-50 text-blue-900"
                          : "text-slate-500",
                      )}
                    >
                      Transcript
                    </button>
                  </div>

                  <div ref={transcriptScrollContainerRef} className="max-h-[360px] overflow-y-auto">
                    {isTranscriptLoading ? (
                      <div className="flex items-center justify-center gap-2 px-5 py-10 text-sm font-medium text-slate-500">
                        <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
                        Loading transcript…
                      </div>
                    ) : transcriptTab === "chapters" ? (
                      <div className="p-3">
                        {chapters.length > 0 ? (
                          <div className="space-y-1">
                            {chapters.map((chapter) => (
                              <button
                                key={`${chapter.startSeconds}-${chapter.title}`}
                                type="button"
                                onClick={() => seekToChapter(chapter.startSeconds)}
                                disabled={!isVimeoReplay}
                                className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors enabled:hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-60"
                              >
                                <span className="w-10 shrink-0 font-mono text-[12px] font-semibold text-blue-600">
                                  {formatTimestamp(chapter.startSeconds)}
                                </span>
                                <span className="text-[13px] font-medium text-slate-700">{chapter.title}</span>
                              </button>
                            ))}
                          </div>
                        ) : (
                          <p className="px-2 py-3 text-[13px] text-slate-500">
                            Chapters have not been created for this replay yet.
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="whitespace-pre-wrap px-5 py-4 text-[14px] leading-7 text-slate-700">
                        {transcriptCues.length > 0
                          ? transcriptTokens.map((token, index) => {
                              const wordIndex = transcriptTokenWordIndexes[index];
                              const isWord = wordIndex >= 0;
                              return (
                                <span
                                  key={index}
                                  ref={isWord && wordIndex === activeWordIndex ? activeTranscriptWordRef : undefined}
                                  className={isWord && wordIndex === activeWordIndex
                                    ? "rounded-sm bg-yellow-300 px-0.5 text-slate-900 shadow-sm"
                                    : undefined}
                                >
                                  {token}
                                </span>
                              );
                            })
                          : transcriptText}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {showReplayContent && (
            <section
              className="relative mb-10 overflow-hidden rounded-2xl border border-slate-200 bg-white p-5 shadow-[0_16px_40px_-30px_rgba(15,23,42,.55)] sm:p-7"
            >
              <div className="absolute inset-x-0 top-0 h-1 bg-gradient-to-r from-violet-600 via-blue-500 to-violet-200" />
              <div className="mb-5 flex items-center gap-3 border-b border-slate-200 pb-4">
                <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-violet-100 text-violet-700">
                  <FileText className="h-4 w-4" />
                </span>
                <div>
                  <h2 className="text-sm font-bold uppercase tracking-wider text-slate-950">Replay content</h2>
                  <p className="mt-0.5 text-xs font-medium text-slate-500">Notes and details for this training.</p>
                </div>
              </div>
              <div
                className="prose prose-slate max-w-none text-[15px] leading-7"
                dangerouslySetInnerHTML={{
                  __html: sanitizedReplayContent,
                }}
              />
            </section>
          )}

          {replay.resources?.length ? (
            <section className="mb-10 rounded-2xl border border-blue-200 bg-gradient-to-br from-blue-50/90 via-white to-blue-50/50 p-5 shadow-[0_16px_40px_-30px_rgba(37,99,235,.55)] sm:p-6">
              <div className="mb-4 flex items-center gap-3 border-b border-blue-200/80 pb-4">
                <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-white shadow-sm">
                  <ExternalLink className="h-4 w-4" />
                </span>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-bold uppercase tracking-wider text-blue-950">Resources</h2>
                    <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-bold text-blue-800">{replay.resources.length}</span>
                  </div>
                  <p className="mt-0.5 text-xs font-medium text-blue-800/70">Helpful links and downloads for this training.</p>
                </div>
              </div>
              <div className="space-y-2">
                {replay.resources.map((resource) => (
                  <a
                    key={resource.id}
                    href={safeHref(resource.url)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group flex items-center gap-3 rounded-xl border border-blue-100 bg-white px-4 py-4 shadow-sm transition-all hover:-translate-y-0.5 hover:border-blue-300 hover:bg-blue-50/70 hover:shadow-md"
                  >
                    <TrainingResourceIcon kind={resource.kind} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-medium text-slate-950">{resource.name}</p>
                      {resource.subtitle && <p className="truncate text-[11px] text-slate-400">{resource.subtitle}</p>}
                    </div>
                    <ExternalLink className="h-4 w-4 shrink-0 text-slate-400 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
                  </a>
                ))}
              </div>
            </section>
          ) : null}

          <section className="mb-12 border-t border-slate-200 pt-8">
            <div className="mb-5 flex items-center gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-violet-100 text-violet-700">
                <MessageCircle className="h-5 w-5" />
              </span>
              <div>
                <h2 className="text-xl font-bold text-slate-950">What did you get most out of this training?</h2>
                <p className="text-sm text-slate-500">Leave a detailed comment below to share what you learned with the community.</p>
              </div>
            </div>

            <form
              className="rounded-2xl border border-violet-100 bg-white p-4 shadow-sm sm:p-5"
              onSubmit={(event) => {
                event.preventDefault();
                if (!commentBody.trim() || commentMutation.isPending) return;
                commentMutation.mutate({ body: commentBody });
              }}
            >
              <Textarea
                value={commentBody}
                onChange={(event) => setCommentBody(event.target.value)}
                maxLength={2000}
                rows={4}
                placeholder="Add your comment about this training…"
                className="min-h-[110px] resize-y border-slate-200 bg-slate-50 text-slate-900 focus-visible:ring-violet-600"
                disabled={commentMutation.isPending}
              />
              <div className="mt-3 flex items-center justify-between gap-3">
                <span className="text-xs text-slate-400">{commentBody.length}/2,000</span>
                <Button
                  type="submit"
                  className="bg-violet-700 font-bold text-white hover:bg-violet-800"
                  disabled={!commentBody.trim() || commentMutation.isPending}
                >
                  {commentMutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Send className="mr-2 h-4 w-4" />}
                  Post Comment
                </Button>
              </div>
            </form>

            <div className="mt-6 space-y-4">
              {rootComments.length ? (
                rootComments.map((comment) => renderComment(comment))
              ) : (
                <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50 px-5 py-8 text-center">
                  <MessageCircle className="mx-auto h-7 w-7 text-slate-300" />
                  <p className="mt-2 font-semibold text-slate-700">Start the conversation</p>
                  <p className="mt-1 text-sm text-slate-500">Be the first member to comment on this training.</p>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { connectBunnyPlayer } from "@/lib/bunny-player";

export type BunnyPlayerHandle = { seek: (seconds: number) => void };

export const BunnyVideoPlayer = forwardRef<BunnyPlayerHandle, {
  playbackEndpoint: string;
  title: string;
  initialTime?: number;
  onTimeUpdate?: (seconds: number) => void;
  onPlaybackProgress?: (seconds: number) => void;
}>(function BunnyVideoPlayer({ playbackEndpoint, title, initialTime = 0, onTimeUpdate, onPlaybackProgress }, ref) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const controller = useRef<ReturnType<typeof connectBunnyPlayer> | null>(null);
  const onTime = useRef(onTimeUpdate);
  onTime.current = onTimeUpdate;
  const onProgress = useRef(onPlaybackProgress);
  onProgress.current = onPlaybackProgress;
  const query = useQuery<{ url: string; expires: number }>({
    queryKey: [playbackEndpoint],
    queryFn: async () => {
      const response = await fetch(playbackEndpoint, { credentials: "include" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Could not load this video.");
      return data;
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
  useImperativeHandle(ref, () => ({
    seek(seconds) {
      controller.current?.seek(seconds);
      iframe.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    },
  }), []);
  useEffect(() => {
    if (!iframe.current || !query.data?.url) return;
    const player = connectBunnyPlayer(iframe.current, (seconds) => onTime.current?.(seconds), initialTime, window, (seconds) => onProgress.current?.(seconds));
    controller.current = player;
    return () => {
      player.dispose();
      if (controller.current === player) controller.current = null;
    };
  }, [query.data?.url, initialTime]);
  return (
    <div className="aspect-video overflow-hidden rounded-xl bg-slate-950">
      {query.isPending ? (
        <div className="flex h-full items-center justify-center gap-2 text-sm text-white"><Loader2 className="h-5 w-5 animate-spin" />Loading video…</div>
      ) : query.isError ? (
        <div className="flex h-full flex-col items-center justify-center gap-3 p-5 text-center text-sm text-white" role="alert">
          <AlertCircle className="h-6 w-6" /><p>{query.error.message}</p>
          <Button variant="secondary" onClick={() => void query.refetch()}>Retry video</Button>
        </div>
      ) : (
        <iframe ref={iframe} src={query.data.url} title={title} className="h-full w-full"
          referrerPolicy="strict-origin-when-cross-origin"
          allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowFullScreen />
      )}
    </div>
  );
});

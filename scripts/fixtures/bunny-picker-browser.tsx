// Test-only entry point, bundled in memory by bunny-upload-browser.test.ts.
// No route or authentication bypass is added to the application.
import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BunnyVideoPicker } from "../../client/src/components/bunny-video-picker";

const replayId = new URLSearchParams(location.search).get("replay") || "replay-a";
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <BunnyVideoPicker replayId={replayId} onSelect={(video) => {
      document.getElementById("selection")!.textContent = JSON.stringify({ replayId, video });
    }} />
    <output id="selection" />
  </QueryClientProvider>,
);

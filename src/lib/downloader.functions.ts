import { createServerFn } from "@tanstack/react-start";

import type { VideoInspectResult } from "./downloader.types";

export const inspectVideoUrl = createServerFn({ method: "POST" })
  .inputValidator((data: { url: string; cookies?: string }) => {
    if (!data || typeof data.url !== "string" || !data.url.trim()) {
      throw new Error("Paste a video URL first.");
    }
    return {
      url: data.url.trim(),
      ...(typeof data.cookies === "string" && data.cookies.trim()
        ? { cookies: data.cookies.trim() }
        : {}),
    };
  })
  .handler(async ({ data }): Promise<VideoInspectResult> => {
    const { inspectVideo } = await import("./downloader.server");
    return inspectVideo(data.url, data.cookies);
  });

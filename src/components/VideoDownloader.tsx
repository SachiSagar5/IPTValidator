import { useEffect, useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  Check,
  ClipboardPaste,
  Download,
  Film,
  Globe,
  History,
  KeyRound,
  Music,
  Search,
  Sparkles,
  Upload,
  User,
  Video,
  X,
  Zap,
} from "lucide-react";

import { Button, Input, Spinner, Textarea } from "@/components/ui/primitives";
import { inspectVideoUrl } from "@/lib/downloader.functions";
import type {
  DownloadJobStage,
  DownloadJobStatus,
  PreparedDownloadMeta,
  StartDownloadResponse,
  VideoFormatOption,
  VideoInspectResult,
} from "@/lib/downloader.types";
import { cn } from "@/lib/utils";

type FormatFilter = "video" | "audio" | "all";

type DownloadRecord = {
  id: string;
  url: string;
  title: string;
  site: string;
  qualityLabel: string;
  ext: string;
  sizeBytes?: number;
  downloadHref: string;
  filename: string;
  at: number;
};

type ActiveJobProgress = {
  optionKey: string;
  optionLabel: string;
  jobId?: string;
  stage: DownloadJobStage;
  percent?: number;
  speed?: string;
  eta?: string;
};

function formatDuration(seconds: number | undefined): string | null {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function buildDownloadHref(token: string, customName?: string): string {
  const params = new URLSearchParams({ token });
  if (customName?.trim()) {
    params.set("name", customName.trim());
  }
  return `/api/public/download?${params.toString()}`;
}

function triggerFileDownload(href: string, filename: string) {
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 1_500);
}

function stageLabel(stage: DownloadJobStage): string {
  switch (stage) {
    case "starting":
      return "Connecting to stream…";
    case "downloading":
      return "Downloading stream…";
    case "merging":
      return "Merging video & audio…";
    case "converting":
      return "Converting audio…";
    case "verifying":
      return "Verifying media file…";
    case "ready":
      return "Ready to save";
    case "cancelled":
      return "Cancelled";
    case "error":
      return "Failed";
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function VideoDownloader({
  onNotify,
}: {
  onNotify: (tone: "ok" | "error", text: string) => void;
}) {
  const inspectFn = useServerFn(inspectVideoUrl);

  const [urlInput, setUrlInput] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [video, setVideo] = useState<VideoInspectResult | null>(null);
  const [customTitle, setCustomTitle] = useState("");
  const [thumbFailed, setThumbFailed] = useState(false);
  const [formatFilter, setFormatFilter] = useState<FormatFilter>("video");

  const [activeJob, setActiveJob] = useState<ActiveJobProgress | null>(null);
  const [readyByKey, setReadyByKey] = useState<
    Record<string, { token: string; href: string; filename: string; expiresAt: number }>
  >({});
  const [lastReady, setLastReady] = useState<{
    href: string;
    filename: string;
    sizeBytes?: number;
  } | null>(null);
  const [history, setHistory] = useState<DownloadRecord[]>([]);
  const [showCookies, setShowCookies] = useState(false);
  const [cookiesText, setCookiesText] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const cookiesFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const videoFormats = useMemo(
    () => (video ? video.formats.filter((f) => f.kind === "video") : []),
    [video],
  );
  const audioFormats = useMemo(
    () => (video ? video.formats.filter((f) => f.kind === "audio") : []),
    [video],
  );

  const visibleFormats = useMemo(() => {
    if (!video) return [];
    if (formatFilter === "video") return videoFormats;
    if (formatFilter === "audio") return audioFormats;
    return video.formats;
  }, [video, formatFilter, videoFormats, audioFormats]);

  async function runInspect(rawUrl: string, overrideCookies?: string) {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      onNotify("error", "Enter a video URL first.");
      return;
    }

    setInspecting(true);
    setInspectError(null);
    setThumbFailed(false);
    setReadyByKey({});
    setLastReady(null);

    const effectiveCookies = (overrideCookies ?? cookiesText).trim();

    try {
      const result = await inspectFn({
        data: {
          url: trimmed,
          ...(effectiveCookies ? { cookies: effectiveCookies } : {}),
        },
      });
      setVideo(result);
      setCustomTitle(result.title);
      if (result.requiresAuth) {
        onNotify(
          "error",
          "YouTube requires browser cookies from this cloud server to unlock streams.",
        );
        return;
      }
      setFormatFilter(result.formats.some((f) => f.kind === "video") ? "video" : "all");
      const vCount = result.formats.filter((f) => f.kind === "video").length;
      const aCount = result.formats.filter((f) => f.kind === "audio").length;
      onNotify(
        "ok",
        `Found ${vCount} video resolution${vCount === 1 ? "" : "s"}${
          aCount > 0 ? ` and ${aCount} audio option${aCount === 1 ? "" : "s"}` : ""
        }.`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not inspect this video URL.";
      setInspectError(msg);
      if (/sign-in|bot|cookies/i.test(msg)) setShowCookies(true);
      setVideo(null);
      onNotify("error", msg);
    } finally {
      setInspecting(false);
    }
  }

  async function handlePasteUrl() {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        onNotify("error", "Clipboard is empty.");
        return;
      }
      setUrlInput(text);
      void runInspect(text);
    } catch {
      onNotify("error", "Clipboard access blocked — paste directly into the box.");
    }
  }

  function cancelActiveDownload() {
    const jobId = activeJobIdRef.current;
    activeJobIdRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setActiveJob(null);
    if (jobId) {
      void fetch(`/api/public/download?job=${encodeURIComponent(jobId)}`, {
        method: "DELETE",
      }).catch(() => {});
    }
  }

  function finishReadyDownload(
    currentVideo: VideoInspectResult,
    option: VideoFormatOption,
    meta: PreparedDownloadMeta,
  ) {
    const cleanTitle = customTitle.trim() || currentVideo.title;
    const href = buildDownloadHref(meta.token, cleanTitle);
    triggerFileDownload(href, meta.filename);

    setReadyByKey((prev) => ({
      ...prev,
      [option.key]: {
        token: meta.token,
        href,
        filename: meta.filename,
        expiresAt: Date.now() + 12 * 60_000,
      },
    }));
    setLastReady({
      href,
      filename: meta.filename,
      ...(meta.sizeBytes ? { sizeBytes: meta.sizeBytes } : {}),
    });
    setHistory((prev) => [
      {
        id: `${Date.now()}-${option.key}`,
        url: currentVideo.url,
        title: cleanTitle,
        site: currentVideo.site,
        qualityLabel: option.qualityLabel,
        ext: option.ext.toUpperCase(),
        ...(meta.sizeBytes ? { sizeBytes: meta.sizeBytes } : {}),
        downloadHref: href,
        filename: meta.filename,
        at: Date.now(),
      },
      ...prev.slice(0, 9),
    ]);

    const sizeSuffix = meta.sizeBytes ? ` (${formatBytes(meta.sizeBytes)})` : "";
    onNotify("ok", `Downloading ${meta.filename}${sizeSuffix}.`);
  }

  async function handleDownloadOption(option: VideoFormatOption) {
    if (!video) return;
    if (activeJob) {
      onNotify("error", "Wait for the current download to finish or cancel it first.");
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    activeJobIdRef.current = null;
    setLastReady(null);
    setActiveJob({
      optionKey: option.key,
      optionLabel: option.qualityLabel,
      stage: "starting",
    });

    try {
      const startRes = await fetch("/api/public/download", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          url: video.url,
          formatId: option.formatId,
          ext: option.ext,
          title: customTitle.trim() || video.title,
          mode: option.kind,
          ...(option.directToken ? { directToken: option.directToken } : {}),
          ...(cookiesText.trim() ? { cookies: cookiesText.trim() } : {}),
        }),
      });

      const startPayload = (await startRes.json().catch(() => null)) as
        (StartDownloadResponse & { error?: undefined }) | { error?: string } | null;

      if (
        !startRes.ok ||
        !startPayload ||
        !("ready" in startPayload) ||
        ("error" in startPayload && startPayload.error)
      ) {
        throw new Error(
          (startPayload && "error" in startPayload && startPayload.error) ||
            `Download failed (HTTP ${startRes.status}).`,
        );
      }

      // Fast path: instant direct progressive stream verified & ready immediately!
      if (startPayload.ready) {
        finishReadyDownload(video, option, startPayload.download);
        return;
      }

      // Async path: poll live progress every 450ms until ready/error/cancelled.
      const jobId = startPayload.jobId;
      activeJobIdRef.current = jobId;
      setActiveJob((prev) => (prev ? { ...prev, jobId } : prev));

      for (;;) {
        await sleep(450, controller.signal);

        const pollRes = await fetch(`/api/public/download?job=${encodeURIComponent(jobId)}`, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });

        const jobPayload = (await pollRes.json().catch(() => null)) as
          (DownloadJobStatus & { error?: string }) | { error?: string } | null;

        if (!pollRes.ok || !jobPayload || !("status" in jobPayload)) {
          throw new Error(
            jobPayload?.error || `Lost track of download job (HTTP ${pollRes.status}).`,
          );
        }

        if (jobPayload.status === "ready" && jobPayload.download) {
          finishReadyDownload(video, option, jobPayload.download);
          return;
        }

        if (jobPayload.status === "cancelled") {
          onNotify("ok", "Download cancelled.");
          return;
        }

        if (jobPayload.status === "error") {
          throw new Error(jobPayload.error || "Could not prepare video download.");
        }

        setActiveJob({
          optionKey: option.key,
          optionLabel: option.qualityLabel,
          jobId,
          stage: jobPayload.stage,
          ...(jobPayload.percent !== undefined ? { percent: jobPayload.percent } : {}),
          ...(jobPayload.speed ? { speed: jobPayload.speed } : {}),
          ...(jobPayload.eta ? { eta: jobPayload.eta } : {}),
        });
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        onNotify("ok", "Download cancelled.");
      } else {
        const msg = err instanceof Error ? err.message : "Could not download this video.";
        onNotify("error", msg);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      activeJobIdRef.current = null;
      setActiveJob(null);
    }
  }

  const durationText = formatDuration(video?.durationSec);

  return (
    <div className="space-y-4">
      <input
        ref={cookiesFileRef}
        type="file"
        accept=".txt,text/plain"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          void file.text().then((txt) => {
            const clean = txt.trim();
            setCookiesText(clean);
            onNotify("ok", `Loaded ${file.name} into session memory.`);
            if (video?.requiresAuth && clean) {
              void runInspect(video.url, clean);
            }
          });
        }}
      />

      {/* URL Input Row */}
      <div className="space-y-2">
        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative flex-1">
            <Input
              aria-label="Video URL"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              className="pr-9 font-mono text-xs"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !inspecting) {
                  void runInspect(urlInput);
                }
              }}
            />
            {urlInput && (
              <button
                type="button"
                aria-label="Clear URL"
                onClick={() => {
                  setUrlInput("");
                  setInspectError(null);
                }}
                className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              className="whitespace-nowrap"
              disabled={inspecting}
              onClick={() => void handlePasteUrl()}
            >
              <ClipboardPaste className="size-3.5" />
              Paste
            </Button>
            <Button
              type="button"
              variant="primary"
              className="whitespace-nowrap"
              disabled={inspecting || !urlInput.trim()}
              onClick={() => void runInspect(urlInput)}
            >
              {inspecting ? (
                <>
                  <Spinner className="size-3.5" />
                  Fetching…
                </>
              ) : (
                <>
                  <Search className="size-3.5" />
                  Fetch resolutions
                </>
              )}
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>
            Supports YouTube, Pornhub, XVideos, XNXX, Vimeo, X/Twitter, Reddit, TikTok, direct
            MP4/HLS, and 1,000+ sites.
          </span>
          <button
            type="button"
            onClick={() => setShowCookies((v) => !v)}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <KeyRound className="size-3" />
            {cookiesText.trim()
              ? "Cookies attached"
              : showCookies
                ? "Hide cookies"
                : "Add cookies.txt (optional)"}
          </button>
        </div>

        {showCookies && (
          <div className="space-y-2 rounded-md border border-border bg-background/40 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-foreground">
                Browser cookies (Netscape cookies.txt or raw Cookie header)
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 px-2 text-[11px]"
                  onClick={() => cookiesFileRef.current?.click()}
                >
                  <Upload className="size-3" />
                  Load .txt
                </Button>
                {cookiesText.trim() && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-[11px]"
                    onClick={() => setCookiesText("")}
                  >
                    Clear
                  </Button>
                )}
              </div>
            </div>
            <Textarea
              rows={3}
              value={cookiesText}
              onChange={(e) => setCookiesText(e.target.value)}
              placeholder="Netscape cookies.txt contents OR Cookie: SID=...; HSID=...;"
              className="font-mono text-[11px]"
            />
            <p className="text-[10px] text-muted-foreground">
              Kept in memory for this session only and immediately wiped after each download.
            </p>
          </div>
        )}
      </div>

      {/* Inspection Error Banner */}
      {inspectError && !inspecting && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-foreground">
          <p className="font-medium text-destructive">Could not load video formats</p>
          <p className="mt-0.5 text-muted-foreground">{inspectError}</p>
        </div>
      )}

      {/* Active Loading State */}
      {inspecting && !video && (
        <div className="flex items-center gap-3 rounded-lg border border-border bg-background/40 px-4 py-6 text-xs text-muted-foreground">
          <Spinner className="size-4 text-primary" />
          <span>Inspecting video page and detecting all available resolutions…</span>
        </div>
      )}

      {/* Video Info + Resolution Options */}
      {video && (
        <div className="space-y-4 rounded-lg border border-border bg-background/40 p-4">
          {/* Preview Header */}
          <div className="flex flex-col gap-4 sm:flex-row">
            <div className="relative aspect-video w-full shrink-0 overflow-hidden rounded-md border border-border bg-surface sm:w-52">
              {video.thumbnail && !thumbFailed ? (
                <img
                  src={video.thumbnail}
                  alt={video.title}
                  referrerPolicy="no-referrer"
                  onError={() => setThumbFailed(true)}
                  className="size-full object-cover"
                />
              ) : (
                <div className="flex size-full items-center justify-center text-muted-foreground">
                  <Film className="size-7 opacity-60" />
                </div>
              )}
              {durationText && (
                <span className="absolute right-1.5 bottom-1.5 rounded bg-background/90 px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground tabular-nums">
                  {durationText}
                </span>
              )}
            </div>

            <div className="flex min-w-0 flex-1 flex-col justify-between gap-3">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1 rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                    <Globe className="size-3 text-primary" />
                    {video.site}
                  </span>
                  {video.uploader && (
                    <span className="inline-flex items-center gap-1 truncate">
                      <User className="size-3" />
                      {video.uploader}
                    </span>
                  )}
                  {!video.requiresAuth && (
                    <span className="font-mono tabular-nums">
                      {videoFormats.length} video · {audioFormats.length} audio
                    </span>
                  )}
                </div>
                <h3 className="line-clamp-2 text-sm font-medium text-foreground">{video.title}</h3>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-muted-foreground">
                  Download filename
                </label>
                <Input
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                  placeholder="Enter file name"
                  className="h-8 text-xs"
                />
              </div>
            </div>
          </div>

          {/* Live Download Progress Banner */}
          {activeJob && (
            <div className="space-y-2 rounded-md border border-primary/40 bg-primary/10 px-3 py-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-foreground">
                  <Spinner className="size-3.5 shrink-0 text-primary" />
                  <span className="truncate font-medium">
                    {stageLabel(activeJob.stage)} ({activeJob.optionLabel})
                  </span>
                  <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                    {[
                      activeJob.percent !== undefined ? `${Math.round(activeJob.percent)}%` : "",
                      activeJob.speed ?? "",
                      activeJob.eta ? `ETA ${activeJob.eta}` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  onClick={cancelActiveDownload}
                >
                  Cancel
                </Button>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface">
                <div
                  className={cn(
                    "h-full rounded-full bg-primary transition-[width] duration-300",
                    activeJob.percent === undefined && "w-1/3 animate-pulse",
                  )}
                  style={
                    activeJob.percent !== undefined
                      ? { width: `${Math.max(4, Math.min(100, activeJob.percent))}%` }
                      : undefined
                  }
                />
              </div>
            </div>
          )}

          {/* Direct Save Fallback Banner (for reusable 15-min link) */}
          {!activeJob && lastReady && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-success/40 bg-success/10 px-3 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2 text-foreground">
                <Check className="size-3.5 shrink-0 text-success" />
                <span className="truncate">
                  Ready: <span className="font-medium">{lastReady.filename}</span>
                  {lastReady.sizeBytes ? (
                    <span className="ml-1.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                      ({formatBytes(lastReady.sizeBytes)})
                    </span>
                  ) : null}
                </span>
              </div>
              <a
                href={lastReady.href}
                download={lastReady.filename}
                rel="noopener"
                className="inline-flex shrink-0 items-center gap-1 rounded border border-success/40 bg-surface px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-secondary"
              >
                <Download className="size-3 text-success" />
                Save file
              </a>
            </div>
          )}

          {/* YouTube / Cloud-IP Verification Unlock Panel */}
          {video.requiresAuth ? (
            <div className="space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3.5 text-xs">
              <div className="space-y-1">
                <p className="font-medium text-foreground">
                  {video.site} verification required for this cloud server
                </p>
                <p className="text-muted-foreground">
                  {video.authNotice ??
                    "This site blocks anonymous requests from cloud server IPs. Attach your browser cookies below to unlock all resolutions."}
                </p>
              </div>
              <Textarea
                rows={3}
                value={cookiesText}
                onChange={(e) => setCookiesText(e.target.value)}
                placeholder="Paste Netscape cookies.txt or raw Cookie: header from youtube.com"
                className="bg-background font-mono text-[11px]"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-8 text-xs"
                    disabled={inspecting}
                    onClick={() => cookiesFileRef.current?.click()}
                  >
                    <Upload className="size-3.5" />
                    Load cookies.txt
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    className="h-8 text-xs"
                    disabled={inspecting || !cookiesText.trim()}
                    onClick={() => void runInspect(video.url, cookiesText)}
                  >
                    {inspecting ? (
                      <>
                        <Spinner className="size-3.5" />
                        Unlocking…
                      </>
                    ) : (
                      <>
                        <KeyRound className="size-3.5" />
                        Unlock resolutions
                      </>
                    )}
                  </Button>
                </div>
                <span className="text-[10px] text-muted-foreground">
                  Export from browser with “Get cookies.txt LOCALLY” · wiped after each download
                </span>
              </div>
            </div>
          ) : (
            <>
              {/* Filter Tabs */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <div className="inline-flex rounded-md border border-border bg-surface p-0.5 text-xs">
                  {(
                    [
                      { id: "video", label: "Video", count: videoFormats.length, Icon: Video },
                      { id: "audio", label: "Audio only", count: audioFormats.length, Icon: Music },
                      { id: "all", label: "All formats", count: video.formats.length, Icon: Film },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setFormatFilter(tab.id)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors",
                        formatFilter === tab.id
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <tab.Icon className="size-3" />
                      {tab.label}
                      <span className="font-mono text-[10px] opacity-80 tabular-nums">
                        ({tab.count})
                      </span>
                    </button>
                  ))}
                </div>
                <span className="text-[11px] text-muted-foreground">
                  Pick a resolution to download
                </span>
              </div>

              {/* Resolution Options Table */}
              {visibleFormats.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  No formats available in this category.
                </p>
              ) : (
                <div className="overflow-hidden rounded-md border border-border">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-surface text-[11px] text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 font-medium">Resolution / Quality</th>
                        <th className="hidden px-3 py-2 font-medium sm:table-cell">
                          Format &amp; Codec
                        </th>
                        <th className="px-3 py-2 text-right font-medium">Est. Size</th>
                        <th className="px-3 py-2 text-right font-medium">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border bg-background/60">
                      {visibleFormats.map((opt) => {
                        const isPreparing = activeJob?.optionKey === opt.key;
                        const readyLink = readyByKey[opt.key];

                        return (
                          <tr
                            key={opt.key}
                            className={cn(
                              "transition-colors hover:bg-secondary/40",
                              isPreparing && "bg-primary/10",
                            )}
                          >
                            <td className="px-3 py-2.5 align-middle">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">
                                  {opt.qualityLabel}
                                </span>
                                {opt.recommended && (
                                  <span className="inline-flex items-center gap-0.5 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                    <Sparkles className="size-2.5" />
                                    Best
                                  </span>
                                )}
                                {opt.directToken && (
                                  <span className="inline-flex items-center gap-0.5 rounded border border-border bg-surface px-1.5 py-0.5 text-[10px] font-medium text-accent">
                                    <Zap className="size-2.5" />
                                    Instant
                                  </span>
                                )}
                              </div>
                              <p className="mt-0.5 text-[11px] text-muted-foreground sm:hidden">
                                {opt.detail}
                              </p>
                            </td>
                            <td className="hidden px-3 py-2.5 align-middle font-mono text-[11px] text-muted-foreground sm:table-cell">
                              {opt.detail}
                            </td>
                            <td className="px-3 py-2.5 text-right align-middle font-mono text-[11px] text-muted-foreground tabular-nums">
                              {formatBytes(opt.sizeBytes)}
                            </td>
                            <td className="px-3 py-2.5 text-right align-middle">
                              <Button
                                size="sm"
                                variant={opt.recommended ? "primary" : "secondary"}
                                className="h-7 px-2.5 text-xs whitespace-nowrap"
                                disabled={Boolean(activeJob)}
                                onClick={() => {
                                  if (readyLink && readyLink.expiresAt > Date.now()) {
                                    const updatedHref = buildDownloadHref(
                                      readyLink.token,
                                      customTitle.trim() || video.title,
                                    );
                                    triggerFileDownload(updatedHref, readyLink.filename);
                                    onNotify("ok", `Downloading ${readyLink.filename}.`);
                                    return;
                                  }
                                  void handleDownloadOption(opt);
                                }}
                              >
                                {isPreparing ? (
                                  <>
                                    <Spinner className="size-3" />
                                    {activeJob?.percent !== undefined
                                      ? `${Math.round(activeJob.percent)}%`
                                      : "Starting…"}
                                  </>
                                ) : readyLink ? (
                                  <>
                                    <Check className="size-3 text-success" />
                                    Save again
                                  </>
                                ) : (
                                  <>
                                    <Download className="size-3" />
                                    Download .{opt.ext}
                                  </>
                                )}
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Empty Hint State */}
      {!video && !inspecting && !inspectError && (
        <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-background/30 px-6 py-10 text-center">
          <span className="flex size-10 items-center justify-center rounded-lg border border-border bg-surface text-primary">
            <Download className="size-5" />
          </span>
          <div className="max-w-md space-y-1">
            <p className="text-sm font-medium text-foreground">Universal video downloader</p>
            <p className="text-xs text-muted-foreground">
              Paste any video link above to list all available resolutions (4K, 1080p, 720p, 480p,
              360p) and audio tracks (MP3, M4A), then download directly to your device.
            </p>
          </div>
        </div>
      )}

      {/* Session Download History */}
      {history.length > 0 && (
        <div className="space-y-2 border-t border-border pt-3">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <History className="size-3.5 text-primary" />
              Recent downloads ({history.length})
            </span>
            <button
              type="button"
              onClick={() => setHistory([])}
              className="text-[11px] hover:text-foreground hover:underline"
            >
              Clear
            </button>
          </div>
          <div className="divide-y divide-border rounded-md border border-border bg-background/40">
            {history.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-foreground">{item.title}</p>
                  <p className="font-mono text-[10px] text-muted-foreground tabular-nums">
                    {item.site} · {item.qualityLabel} · {item.ext} · {formatBytes(item.sizeBytes)}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <a
                    href={item.downloadHref}
                    download={item.filename}
                    rel="noopener"
                    className="inline-flex h-7 items-center gap-1 rounded border border-border bg-surface px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-secondary"
                  >
                    <Download className="size-3" />
                    Save
                  </a>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-[11px] whitespace-nowrap"
                    disabled={inspecting}
                    onClick={() => {
                      setUrlInput(item.url);
                      void runInspect(item.url);
                    }}
                  >
                    Load again
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

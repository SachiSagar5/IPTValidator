import { useEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardPaste,
  Download,
  FileText,
  Film,
  History,
  Magnet,
  Music,
  Play,
  Search,
  Subtitles,
  Trash2,
  Upload,
  X,
} from "lucide-react";

import { TorrentVideoPlayer } from "@/components/TorrentVideoPlayer";
import { Button, Input, Spinner } from "@/components/ui/primitives";
import {
  buildTorrentStreamUrl,
  type TorrentFileInfo,
  type TorrentSessionSnapshot,
  type TorrentStreamMode,
} from "@/lib/torrent.types";
import { cn } from "@/lib/utils";

type FileFilter = "video" | "all";

type RecentMagnet = {
  infoHash: string;
  name: string;
  magnet: string;
  videoCount: number;
  totalSize: number;
  at: number;
};

const HISTORY_KEY = "streamcheck.torrent.history.v1";

/** Official Blender Foundation public-domain open movie magnet (includes HTTP WebSeed + public trackers). */
const SAMPLE_MAGNET =
  "magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel&tr=udp%3A%2F%2Fexplodie.org%3A6969&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969&tr=udp%3A%2F%2Ftracker.empire-js.us%3A1337&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=wss%3A%2F%2Ftracker.btorrent.xyz&tr=wss%3A%2F%2Ftracker.fastcast.nz&tr=wss%3A%2F%2Ftracker.openwebtorrent.com&ws=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2F&xs=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2Fsintel.torrent";

function formatBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSpeed(bps: number): string {
  if (!bps || bps <= 0) return "0 KB/s";
  if (bps < 1024 * 1024) return `${Math.max(1, Math.round(bps / 1024))} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

function readHistory(): RecentMagnet[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as RecentMagnet[]).slice(0, 8) : [];
  } catch {
    return [];
  }
}

function writeHistory(items: RecentMagnet[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, 8)));
  } catch {
    // ignore storage quota errors
  }
}

function naturalPathCompare(a: TorrentFileInfo, b: TorrentFileInfo): number {
  return a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" });
}

export function TorrentPlayer({
  onNotify,
}: {
  onNotify: (tone: "ok" | "error", text: string) => void;
}) {
  const [magnetInput, setMagnetInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [session, setSession] = useState<TorrentSessionSnapshot | null>(null);
  const [fileFilter, setFileFilter] = useState<FileFilter>("video");
  const [fileSearch, setFileSearch] = useState("");
  const [activeFileIndex, setActiveFileIndex] = useState<number | null>(null);
  const [streamMode, setStreamMode] = useState<TorrentStreamMode>("direct");
  const [playerReloadKey, setPlayerReloadKey] = useState(0);
  const [history, setHistory] = useState<RecentMagnet[]>([]);

  const torrentFileRef = useRef<HTMLInputElement>(null);
  const playerBoxRef = useRef<HTMLDivElement>(null);
  const activeMagnetRef = useRef<string>("");

  useEffect(() => {
    setHistory(readHistory());
  }, []);

  // Live polling for metadata resolution and active swarm metrics
  useEffect(() => {
    if (!session || session.status === "error") return;
    const isFetchingMeta = session.status === "fetching-metadata";
    const intervalMs = isFetchingMeta ? 1200 : activeFileIndex !== null ? 2000 : 4000;
    let cancelled = false;

    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await fetch(
            `/api/public/torrent?infoHash=${encodeURIComponent(session.infoHash)}`,
            { cache: "no-store" },
          );
          if (!res.ok) return;
          const next = (await res.json()) as TorrentSessionSnapshot;
          if (cancelled) return;
          setSession(next);
          if (isFetchingMeta && next.status === "ready") {
            const vCount = next.videoCount;
            setFileFilter(vCount > 0 ? "video" : "all");
            onNotify(
              "ok",
              vCount > 0
                ? `Loaded ${next.name} — ${vCount} video file${vCount === 1 ? "" : "s"} ready to watch.`
                : `Loaded ${next.name} (${next.files.length} files).`,
            );
            if (activeMagnetRef.current) {
              setHistory((prev) => {
                const updated: RecentMagnet[] = [
                  {
                    infoHash: next.infoHash,
                    name: next.name,
                    magnet: activeMagnetRef.current,
                    videoCount: next.videoCount,
                    totalSize: next.totalSize,
                    at: Date.now(),
                  },
                  ...prev.filter((h) => h.infoHash !== next.infoHash),
                ].slice(0, 8);
                writeHistory(updated);
                return updated;
              });
            }
          }
        } catch {
          // ignore transient poll failure
        }
      })();
    }, intervalMs);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [session, activeFileIndex, onNotify]);

  const videoFiles = useMemo(() => {
    if (!session) return [];
    const vids = session.files.filter((f) => f.kind === "video");
    return [...vids].sort(naturalPathCompare);
  }, [session]);

  const subtitleFiles = useMemo(() => {
    if (!session) return [];
    return session.files.filter((f) => f.kind === "subtitle").slice(0, 8);
  }, [session]);

  const visibleFiles = useMemo(() => {
    if (!session) return [];
    const base = fileFilter === "video" ? videoFiles : [...session.files].sort(naturalPathCompare);
    const q = fileSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((f) => f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q));
  }, [session, fileFilter, videoFiles, fileSearch]);

  const activeFile = useMemo(() => {
    if (!session || activeFileIndex === null) return null;
    return session.files.find((f) => f.index === activeFileIndex) ?? null;
  }, [session, activeFileIndex]);

  async function submitTorrent(payload: { magnet?: string; torrentBase64?: string }) {
    setLoading(true);
    setLoadError(null);
    setActiveFileIndex(null);
    setStreamMode("direct");

    if (payload.magnet) {
      activeMagnetRef.current = payload.magnet.trim();
    } else {
      activeMagnetRef.current = "";
    }

    try {
      const res = await fetch("/api/public/torrent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => null)) as
        (TorrentSessionSnapshot & { error?: string }) | { error?: string } | null;

      if (!res.ok || !data || !("infoHash" in data)) {
        throw new Error(data?.error || `Could not load torrent (HTTP ${res.status}).`);
      }

      setSession(data);
      if (data.status === "ready") {
        setFileFilter(data.videoCount > 0 ? "video" : "all");
        if (payload.magnet) {
          setHistory((prev) => {
            const updated: RecentMagnet[] = [
              {
                infoHash: data.infoHash,
                name: data.name,
                magnet: payload.magnet!.trim(),
                videoCount: data.videoCount,
                totalSize: data.totalSize,
                at: Date.now(),
              },
              ...prev.filter((h) => h.infoHash !== data.infoHash),
            ].slice(0, 8);
            writeHistory(updated);
            return updated;
          });
        }
        onNotify(
          "ok",
          data.videoCount > 0
            ? `Found ${data.videoCount} video file${data.videoCount === 1 ? "" : "s"} in "${data.name}".`
            : `Loaded "${data.name}" (${data.files.length} files).`,
        );
      } else if (data.status === "fetching-metadata") {
        onNotify("ok", "Connecting to peers and fetching torrent file list…");
      } else if (data.error) {
        setLoadError(data.error);
        onNotify("error", data.error);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not load magnet link.";
      setLoadError(msg);
      onNotify("error", msg);
    } finally {
      setLoading(false);
    }
  }

  async function handlePasteMagnet() {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        onNotify("error", "Clipboard is empty.");
        return;
      }
      setMagnetInput(text);
      void submitTorrent({ magnet: text });
    } catch {
      onNotify("error", "Clipboard access blocked — paste directly into the field.");
    }
  }

  async function handleTorrentFileUpload(file: File) {
    if (file.size > 8 * 1024 * 1024) {
      onNotify("error", "Torrent file is too large (max 8 MB).");
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = "";
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]!);
      }
      const b64 = btoa(binary);
      void submitTorrent({ torrentBase64: b64 });
    } catch {
      onNotify("error", "Could not read that .torrent file.");
    }
  }

  function startWatching(file: TorrentFileInfo, mode: TorrentStreamMode = "direct") {
    setActiveFileIndex(file.index);
    setStreamMode(mode);
    setPlayerReloadKey((k) => k + 1);
    requestAnimationFrame(() => {
      playerBoxRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  async function stopSession() {
    if (!session) return;
    const hash = session.infoHash;
    setActiveFileIndex(null);
    setSession(null);
    setLoadError(null);
    try {
      await fetch(`/api/public/torrent?infoHash=${encodeURIComponent(hash)}`, {
        method: "DELETE",
      });
    } catch {
      // ignore
    }
    onNotify("ok", "Torrent session stopped and temporary cache cleared.");
  }

  return (
    <div className="space-y-4">
      <input
        ref={torrentFileRef}
        type="file"
        accept=".torrent,application/x-bittorrent"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void handleTorrentFileUpload(f);
        }}
      />

      {/* Magnet Input Row */}
      <div className="space-y-2">
        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative flex-1">
            <Input
              aria-label="Magnet link or infoHash"
              value={magnetInput}
              onChange={(e) => setMagnetInput(e.target.value)}
              placeholder="magnet:?xt=urn:btih:..."
              className="pr-9 font-mono text-xs"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !loading && magnetInput.trim()) {
                  void submitTorrent({ magnet: magnetInput });
                }
              }}
            />
            {magnetInput && (
              <button
                type="button"
                aria-label="Clear magnet link"
                onClick={() => {
                  setMagnetInput("");
                  setLoadError(null);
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
              className="whitespace-nowrap shrink-0"
              disabled={loading}
              onClick={() => void handlePasteMagnet()}
            >
              <ClipboardPaste className="size-3.5" />
              Paste
            </Button>
            <Button
              type="button"
              variant="secondary"
              className="whitespace-nowrap shrink-0"
              disabled={loading}
              onClick={() => torrentFileRef.current?.click()}
            >
              <Upload className="size-3.5" />
              .torrent
            </Button>
            <Button
              type="button"
              variant="primary"
              className="whitespace-nowrap shrink-0"
              disabled={loading || !magnetInput.trim()}
              onClick={() => void submitTorrent({ magnet: magnetInput })}
            >
              {loading ? (
                <>
                  <Spinner className="size-3.5" />
                  Fetching…
                </>
              ) : (
                <>
                  <Search className="size-3.5" />
                  Fetch files
                </>
              )}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>
            Supports magnet:? links, 40-char infoHashes, and .torrent files with instant video
            streaming.
          </span>
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setMagnetInput(SAMPLE_MAGNET);
              void submitTorrent({ magnet: SAMPLE_MAGNET });
            }}
            className="shrink-0 font-medium text-primary transition-colors hover:underline disabled:opacity-50"
          >
            Load sample movie (Sintel)
          </button>
        </div>
      </div>

      {/* Error Banner */}
      {loadError && !loading && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-foreground">
          <p className="font-medium text-destructive">Could not load torrent</p>
          <p className="mt-0.5 text-muted-foreground">{loadError}</p>
        </div>
      )}

      {/* Active Metadata Discovery State */}
      {session && session.status === "fetching-metadata" && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-background/40 px-4 py-4 text-xs">
          <div className="flex min-w-0 items-center gap-3">
            <Spinner className="size-4 shrink-0 text-primary" />
            <div className="min-w-0">
              <p className="truncate font-medium text-foreground">
                Fetching file list for {session.name}
              </p>
              <p className="mt-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                {session.peersConnected} peers connected · {session.peersKnown} discovered ·{" "}
                {session.trackersCount} trackers
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 shrink-0 text-xs"
            onClick={() => void stopSession()}
          >
            Cancel
          </Button>
        </div>
      )}

      {/* Integrated Cinema Video Player */}
      {session && session.status === "ready" && activeFile && (
        <div ref={playerBoxRef}>
          <TorrentVideoPlayer
            session={session}
            activeFile={activeFile}
            videoFiles={videoFiles}
            subtitleFiles={subtitleFiles}
            streamMode={streamMode}
            reloadKey={playerReloadKey}
            onSelectFile={(file) => startWatching(file, "direct")}
            onChangeMode={(mode) => {
              setStreamMode(mode);
              setPlayerReloadKey((k) => k + 1);
            }}
            onRetry={() => setPlayerReloadKey((k) => k + 1)}
            onClose={() => setActiveFileIndex(null)}
          />
        </div>
      )}

      {/* Loaded Torrent Workspace & File Browser */}
      {session && session.status === "ready" && (
        <div className="space-y-3 rounded-lg border border-border bg-background/40 p-4">
          {/* Torrent Summary Header */}
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="truncate text-sm font-medium text-foreground">{session.name}</h3>
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                <span>{formatBytes(session.totalSize)}</span>
                <span aria-hidden="true">·</span>
                <span>
                  {session.videoCount} video{session.videoCount === 1 ? "" : "s"}
                </span>
                <span aria-hidden="true">·</span>
                <span>{session.files.length} total files</span>
                {session.subtitleCount > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {session.subtitleCount} subtitle{session.subtitleCount === 1 ? "" : "s"}
                    </span>
                  </>
                )}
                {session.mode === "p2p" && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{session.peersConnected} peers</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatSpeed(session.downloadSpeedBps)}</span>
                  </>
                )}
              </div>
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-destructive"
              onClick={() => void stopSession()}
            >
              <Trash2 className="size-3.5" />
              Stop torrent
            </Button>
          </div>

          {session.notice && (
            <p className="rounded-md border border-border bg-surface px-3 py-2 text-xs text-muted-foreground">
              {session.notice}
            </p>
          )}

          {/* Filter Tabs & Search */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-md border border-border bg-surface p-0.5 text-xs">
              {(
                [
                  { id: "video", label: "Videos", count: videoFiles.length },
                  { id: "all", label: "All files", count: session.files.length },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFileFilter(tab.id)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors",
                    fileFilter === tab.id
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tab.label}
                  <span className="font-mono text-[10px] opacity-80 tabular-nums">
                    ({tab.count})
                  </span>
                </button>
              ))}
            </div>

            {session.files.length > 5 && (
              <Input
                value={fileSearch}
                onChange={(e) => setFileSearch(e.target.value)}
                placeholder="Filter files…"
                className="h-7 w-full text-xs sm:w-56"
              />
            )}
          </div>

          {/* File List Table */}
          {visibleFiles.length === 0 ? (
            <div className="py-6 text-center text-xs text-muted-foreground">
              {fileFilter === "video" && session.videoCount === 0
                ? 'No video files were found in this torrent. Switch to "All files" to inspect its contents.'
                : "No files match your search filter."}
            </div>
          ) : (
            <div className="overflow-hidden rounded-md border border-border">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-surface text-[11px] text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">File</th>
                    <th className="hidden px-3 py-2 font-medium sm:table-cell">Type</th>
                    <th className="px-3 py-2 text-right font-medium">Size</th>
                    <th className="px-3 py-2 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border bg-background/60">
                  {visibleFiles.map((file) => {
                    const isPlaying = activeFileIndex === file.index;
                    const canPlay = file.kind === "video" || file.kind === "audio";
                    const canStream =
                      session.mode === "p2p" ||
                      (session.mode === "webseed" && Boolean(file.webSeedUrl));
                    const folderPrefix = file.path.includes("/")
                      ? file.path.slice(0, file.path.lastIndexOf("/"))
                      : "";

                    return (
                      <tr
                        key={file.index}
                        className={cn(
                          "transition-colors hover:bg-secondary/40",
                          isPlaying && "bg-primary/10",
                        )}
                      >
                        <td className="max-w-0 px-3 py-2.5 align-middle">
                          <div className="flex items-center gap-2">
                            {file.kind === "video" ? (
                              <Film className="size-3.5 shrink-0 text-primary" />
                            ) : file.kind === "audio" ? (
                              <Music className="size-3.5 shrink-0 text-accent" />
                            ) : file.kind === "subtitle" ? (
                              <Subtitles className="size-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                            )}
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-medium text-foreground">{file.name}</p>
                              {folderPrefix && (
                                <p className="truncate font-mono text-[10px] text-muted-foreground">
                                  {folderPrefix}
                                </p>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="hidden px-3 py-2.5 align-middle font-mono text-[11px] text-muted-foreground sm:table-cell">
                          {file.ext ? file.ext.toUpperCase() : "FILE"}
                        </td>
                        <td className="px-3 py-2.5 text-right align-middle font-mono text-[11px] text-muted-foreground tabular-nums whitespace-nowrap">
                          {formatBytes(file.length)}
                        </td>
                        <td className="px-3 py-2.5 text-right align-middle">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {canPlay && (
                              <Button
                                size="sm"
                                variant={isPlaying ? "secondary" : "primary"}
                                className="h-7 px-2.5 text-xs whitespace-nowrap"
                                disabled={!canStream}
                                onClick={() => startWatching(file)}
                              >
                                <Play className="size-3" />
                                {isPlaying ? "Playing" : "Watch"}
                              </Button>
                            )}
                            {canStream && (
                              <a
                                href={buildTorrentStreamUrl(session.infoHash, file.index, {
                                  download: true,
                                })}
                                download={file.name}
                                rel="noopener"
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-surface px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-secondary whitespace-nowrap"
                              >
                                <Download className="size-3" />
                                Save
                              </a>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Empty State */}
      {!session && !loading && !loadError && (
        <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-background/30 px-6 py-10 text-center">
          <span className="flex size-10 items-center justify-center rounded-lg border border-border bg-surface text-primary">
            <Magnet className="size-5" />
          </span>
          <div className="max-w-md space-y-1">
            <p className="text-sm font-medium text-foreground">Stream video files from magnets</p>
            <p className="text-xs text-muted-foreground">
              Paste a magnet link or upload a .torrent file to list every file inside, filter for
              video files, and stream directly in the built-in player with seeking and subtitle
              support.
            </p>
          </div>
        </div>
      )}

      {/* Recent Magnet History */}
      {history.length > 0 && (
        <div className="space-y-2 border-t border-border pt-3">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <History className="size-3.5 text-primary" />
              Recent magnets ({history.length})
            </span>
            <button
              type="button"
              onClick={() => {
                setHistory([]);
                writeHistory([]);
              }}
              className="text-[11px] hover:text-foreground hover:underline"
            >
              Clear
            </button>
          </div>
          <div className="divide-y divide-border rounded-md border border-border bg-background/40">
            {history.map((item) => (
              <div
                key={item.infoHash}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-foreground">{item.name}</p>
                  <p className="font-mono text-[10px] text-muted-foreground tabular-nums">
                    {item.videoCount} video{item.videoCount === 1 ? "" : "s"} ·{" "}
                    {formatBytes(item.totalSize)} · {item.infoHash.slice(0, 10)}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11px] whitespace-nowrap"
                  disabled={loading}
                  onClick={() => {
                    setMagnetInput(item.magnet);
                    void submitTorrent({ magnet: item.magnet });
                  }}
                >
                  Load
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

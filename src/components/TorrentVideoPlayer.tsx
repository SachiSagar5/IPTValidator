import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AudioLines,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Download,
  Film,
  ListVideo,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scaling,
  Subtitles,
  Volume2,
  VolumeX,
  Wand2,
  X,
} from "lucide-react";

import { Button, Spinner } from "@/components/ui/primitives";
import {
  buildTorrentStreamUrl,
  type TorrentAudioTrack,
  type TorrentFileInfo,
  type TorrentMediaProbe,
  type TorrentSessionSnapshot,
  type TorrentStreamMode,
} from "@/lib/torrent.types";
import { cn } from "@/lib/utils";

function formatClock(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return "00:00";
  const sec = Math.floor(totalSeconds);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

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

function cleanDisplayTitle(filename: string): string {
  return filename
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

type VideoScreenMode = "fit" | "fill" | "stretch";

const SCREEN_MODE_OPTIONS: ReadonlyArray<{
  id: VideoScreenMode;
  label: string;
  hint: string;
  objectClass: string;
}> = [
  { id: "fit", label: "Fit", hint: "Original aspect ratio", objectClass: "object-contain" },
  { id: "fill", label: "Fill", hint: "Zoom to fill screen", objectClass: "object-cover" },
  { id: "stretch", label: "Stretch", hint: "Stretch to full frame", objectClass: "object-fill" },
];

const ISO_LANG_FALLBACK: Record<string, string> = {
  fre: "French",
  fra: "French",
  ger: "German",
  deu: "German",
  dut: "Dutch",
  nld: "Dutch",
  chi: "Chinese",
  zho: "Chinese",
  rum: "Romanian",
  ron: "Romanian",
  cze: "Czech",
  ces: "Czech",
  gre: "Greek",
  ell: "Greek",
  per: "Persian",
  fas: "Persian",
};

function formatLanguageCode(code: string | null): string | null {
  if (!code) return null;
  const clean = code.trim().toLowerCase();
  if (!clean || clean === "und") return null;
  if (ISO_LANG_FALLBACK[clean]) return ISO_LANG_FALLBACK[clean];
  try {
    const dn = new Intl.DisplayNames(["en"], { type: "language" });
    const resolved = dn.of(clean);
    if (resolved && resolved.toLowerCase() !== clean) return resolved;
  } catch {
    // ignore unsupported locale tag
  }
  return clean.toUpperCase();
}

function formatAudioChannels(ch: number | null): string | null {
  if (!ch || ch <= 0) return null;
  if (ch === 1) return "Mono";
  if (ch === 2) return "2.0";
  if (ch === 6) return "5.1";
  if (ch === 8) return "7.1";
  return `${ch}ch`;
}

function formatAudioTrackLabel(track: TorrentAudioTrack): string {
  const lang = formatLanguageCode(track.language);
  const title = track.title?.trim() || null;
  if (lang && title) {
    return title.toLowerCase().includes(lang.toLowerCase()) ? title : `${lang} — ${title}`;
  }
  if (lang) return lang;
  if (title) return title;
  return `Audio Track ${track.index + 1}`;
}

type BrowserAudioTrack = {
  label?: string;
  language?: string;
  enabled: boolean;
};

type VideoWithAudioTracks = HTMLVideoElement & {
  audioTracks?: ArrayLike<BrowserAudioTrack>;
};

export function TorrentVideoPlayer({
  session,
  activeFile,
  videoFiles,
  subtitleFiles,
  streamMode,
  reloadKey,
  onSelectFile,
  onChangeMode,
  onRetry,
  onClose,
}: {
  session: TorrentSessionSnapshot;
  activeFile: TorrentFileInfo;
  videoFiles: TorrentFileInfo[];
  subtitleFiles: TorrentFileInfo[];
  streamMode: TorrentStreamMode;
  reloadKey: number;
  onSelectFile: (file: TorrentFileInfo) => void;
  onChangeMode: (mode: TorrentStreamMode) => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const seekBarRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const osdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDirectSeekRef = useRef<number | null>(null);

  const [seekOffset, setSeekOffset] = useState(0);
  const [probedDuration, setProbedDuration] = useState<number | null>(null);
  const [audioTracks, setAudioTracks] = useState<TorrentAudioTrack[]>([]);
  const [selectedAudioIndex, setSelectedAudioIndex] = useState(0);
  const [probeCompleted, setProbeCompleted] = useState(false);
  const [directMetaLoaded, setDirectMetaLoaded] = useState(false);
  const [rawCurrentTime, setRawCurrentTime] = useState(0);
  const [rawDuration, setRawDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(true);
  const [slowBuffer, setSlowBuffer] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);

  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [screenMode, setScreenMode] = useState<VideoScreenMode>("fit");
  const [osdMessage, setOsdMessage] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [audioMenuOpen, setAudioMenuOpen] = useState(false);
  const [subMenuOpen, setSubMenuOpen] = useState(false);
  const [screenMenuOpen, setScreenMenuOpen] = useState(false);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [activeSubIndex, setActiveSubIndex] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState<{ pct: number; sec: number } | null>(null);

  const isServerStream = streamMode === "remux" || streamMode === "transcode";
  const effectiveDuration =
    rawDuration > 0 && Number.isFinite(rawDuration) ? rawDuration : (probedDuration ?? 0);
  const effectiveCurrentTime = isServerStream ? seekOffset + rawCurrentTime : rawCurrentTime;
  const effectiveBufferedEnd = isServerStream ? seekOffset + bufferedEnd : bufferedEnd;

  const activeVideoPosition = useMemo(
    () => videoFiles.findIndex((f) => f.index === activeFile.index),
    [videoFiles, activeFile.index],
  );

  const flashOsd = useCallback((msg: string) => {
    setOsdMessage(msg);
    if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    osdTimerRef.current = setTimeout(() => setOsdMessage(null), 1_400);
  }, []);

  const closeAllMenus = useCallback(() => {
    setAudioMenuOpen(false);
    setSubMenuOpen(false);
    setScreenMenuOpen(false);
    setSpeedMenuOpen(false);
  }, []);

  // Reset per-file playback state whenever the active file changes
  useEffect(() => {
    pendingDirectSeekRef.current = null;
    setSeekOffset(0);
    setProbedDuration(null);
    setAudioTracks([]);
    setSelectedAudioIndex(0);
    setProbeCompleted(false);
    setDirectMetaLoaded(false);
    setRawCurrentTime(0);
    setRawDuration(0);
    setBufferedEnd(0);
    setIsPlaying(false);
    setIsBuffering(true);
    setSlowBuffer(false);
    setAutoplayBlocked(false);
    setPlayerError(null);
    setActiveSubIndex(null);
    closeAllMenus();
  }, [session.infoHash, activeFile.index, closeAllMenus]);

  // Reset error & buffering when stream mode or reloadKey changes
  useEffect(() => {
    setRawCurrentTime(0);
    setBufferedEnd(0);
    setIsBuffering(true);
    setSlowBuffer(false);
    setAutoplayBlocked(false);
    setPlayerError(null);
    if (streamMode === "direct") {
      setSeekOffset(0);
    }
  }, [streamMode, reloadKey]);

  // Probe duration & all embedded audio tracks via ffprobe.
  // Runs immediately in remux/transcode mode, or right after container metadata loads in Direct mode
  // (reading cached header bytes with zero startup impact!).
  useEffect(() => {
    if (!session.transcodeAvailable || probeCompleted) return;
    if (!isServerStream && !directMetaLoaded) return;
    const ac = new AbortController();
    void (async () => {
      try {
        const res = await fetch(
          buildTorrentStreamUrl(session.infoHash, activeFile.index, { probe: true }),
          { signal: ac.signal, cache: "no-store" },
        );
        if (!res.ok) return;
        const data = (await res.json()) as Partial<TorrentMediaProbe>;
        if (typeof data.durationSec === "number" && data.durationSec > 0) {
          setProbedDuration(data.durationSec);
        }
        if (Array.isArray(data.audioTracks) && data.audioTracks.length > 0) {
          setAudioTracks(data.audioTracks);
        }
        setProbeCompleted(true);
      } catch {
        // ignore probe abort/error
      }
    })();
    return () => ac.abort();
  }, [
    isServerStream,
    directMetaLoaded,
    probeCompleted,
    session.infoHash,
    session.transcodeAvailable,
    activeFile.index,
  ]);

  // Detect slow initial buffering (>10s) to show actionable recovery bar
  useEffect(() => {
    if (!isBuffering || playerError || autoplayBlocked) {
      setSlowBuffer(false);
      return;
    }
    const timer = setTimeout(() => setSlowBuffer(true), 10_000);
    return () => clearTimeout(timer);
  }, [
    isBuffering,
    playerError,
    autoplayBlocked,
    streamMode,
    reloadKey,
    seekOffset,
    selectedAudioIndex,
  ]);

  // Track fullscreen state
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  // Auto-hide controls after 3s of mouse inactivity while playing
  const anyMenuOpen = drawerOpen || audioMenuOpen || subMenuOpen || screenMenuOpen || speedMenuOpen;

  const bumpControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused && !anyMenuOpen) {
        setControlsVisible(false);
      }
    }, 3_000);
  }, [anyMenuOpen]);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    };
  }, []);

  const videoSrc = useMemo(
    () =>
      buildTorrentStreamUrl(session.infoHash, activeFile.index, {
        mode: streamMode,
        ...(isServerStream && seekOffset > 0 ? { startSec: seekOffset } : {}),
        ...(isServerStream ? { audioIndex: selectedAudioIndex } : {}),
      }),
    [
      session.infoHash,
      activeFile.index,
      streamMode,
      isServerStream,
      seekOffset,
      selectedAudioIndex,
    ],
  );

  // Sync playbackRate & volume to the <video> element
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = volume;
    v.muted = muted;
    v.playbackRate = playbackRate;
  }, [volume, muted, playbackRate, videoSrc, reloadKey]);

  const togglePlay = useCallback(() => {
    closeAllMenus();
    const v = videoRef.current;
    if (!v) return;
    setAutoplayBlocked(false);
    if (v.paused) {
      void v.play().catch(() => {
        setAutoplayBlocked(true);
      });
    } else {
      v.pause();
    }
    bumpControls();
  }, [bumpControls, closeAllMenus]);

  const seekTo = useCallback(
    (targetSeconds: number) => {
      const clamped = Math.max(
        0,
        effectiveDuration > 0 ? Math.min(effectiveDuration - 0.5, targetSeconds) : targetSeconds,
      );
      if (isServerStream) {
        setSeekOffset(Math.floor(clamped));
        setRawCurrentTime(0);
        setBufferedEnd(0);
        setIsBuffering(true);
      } else {
        const v = videoRef.current;
        if (v) {
          v.currentTime = clamped;
          setRawCurrentTime(clamped);
        }
      }
      bumpControls();
    },
    [effectiveDuration, isServerStream, bumpControls],
  );

  const skipBy = useCallback(
    (delta: number) => {
      seekTo(effectiveCurrentTime + delta);
    },
    [effectiveCurrentTime, seekTo],
  );

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void el.requestFullscreen().catch(() => {});
    }
  }, []);

  const togglePip = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (document.pictureInPictureElement) {
      void document.exitPictureInPicture().catch(() => {});
    } else if ("requestPictureInPicture" in v) {
      void v.requestPictureInPicture().catch(() => {});
    }
  }, []);

  const selectScreenMode = useCallback(
    (nextMode: VideoScreenMode) => {
      setScreenMode(nextMode);
      setScreenMenuOpen(false);
      const opt = SCREEN_MODE_OPTIONS.find((o) => o.id === nextMode);
      if (opt) flashOsd(`Screen: ${opt.label}`);
      bumpControls();
    },
    [bumpControls, flashOsd],
  );

  const cycleScreenMode = useCallback(() => {
    const idx = SCREEN_MODE_OPTIONS.findIndex((o) => o.id === screenMode);
    const next = SCREEN_MODE_OPTIONS[(idx + 1) % SCREEN_MODE_OPTIONS.length];
    if (next) selectScreenMode(next.id);
  }, [screenMode, selectScreenMode]);

  const selectAudioTrack = useCallback(
    (track: TorrentAudioTrack) => {
      setAudioMenuOpen(false);
      setSelectedAudioIndex(track.index);
      flashOsd(`Audio: ${formatAudioTrackLabel(track)}`);

      const nativeTracks = (videoRef.current as VideoWithAudioTracks | null)?.audioTracks;
      if (streamMode === "direct" && nativeTracks && nativeTracks.length > 1) {
        for (let i = 0; i < nativeTracks.length; i++) {
          const item = nativeTracks[i];
          if (item) item.enabled = i === track.index;
        }
        bumpControls();
        return;
      }

      const resumeAt = Math.floor(effectiveCurrentTime);
      setSeekOffset(resumeAt);
      setRawCurrentTime(0);
      setBufferedEnd(0);
      setIsBuffering(true);
      if (streamMode === "direct" && session.transcodeAvailable) {
        onChangeMode("remux");
      }
      bumpControls();
    },
    [
      streamMode,
      effectiveCurrentTime,
      session.transcodeAvailable,
      onChangeMode,
      flashOsd,
      bumpControls,
    ],
  );

  const handleModeSwitch = useCallback(
    (nextMode: TorrentStreamMode) => {
      const resumeAt = Math.floor(effectiveCurrentTime);
      if (nextMode === "direct") {
        pendingDirectSeekRef.current = resumeAt > 1 ? resumeAt : null;
      } else if (resumeAt > 0) {
        pendingDirectSeekRef.current = null;
        setSeekOffset(resumeAt);
      }
      onChangeMode(nextMode);
    },
    [effectiveCurrentTime, onChangeMode],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      switch (e.key) {
        case " ":
        case "k":
        case "K":
          e.preventDefault();
          togglePlay();
          break;
        case "ArrowLeft":
        case "j":
        case "J":
          e.preventDefault();
          skipBy(-10);
          break;
        case "ArrowRight":
        case "l":
        case "L":
          e.preventDefault();
          skipBy(10);
          break;
        case "ArrowUp":
          e.preventDefault();
          setMuted(false);
          setVolume((v) => Math.min(1, Math.round((v + 0.1) * 10) / 10));
          bumpControls();
          break;
        case "ArrowDown":
          e.preventDefault();
          setVolume((v) => Math.max(0, Math.round((v - 0.1) * 10) / 10));
          bumpControls();
          break;
        case "m":
        case "M":
          e.preventDefault();
          setMuted((m) => !m);
          bumpControls();
          break;
        case "f":
        case "F":
          e.preventDefault();
          toggleFullscreen();
          break;
        case "a":
        case "A":
          e.preventDefault();
          cycleScreenMode();
          break;
        default:
          break;
      }
    },
    [togglePlay, skipBy, toggleFullscreen, cycleScreenMode, bumpControls],
  );

  const handleSeekBarClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const bar = seekBarRef.current;
    if (!bar || effectiveDuration <= 0) return;
    const rect = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(pct * effectiveDuration);
  };

  const handleSeekBarMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const bar = seekBarRef.current;
    if (!bar || effectiveDuration <= 0) return;
    const rect = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setHoverTime({ pct: pct * 100, sec: pct * effectiveDuration });
  };

  const playedPct =
    effectiveDuration > 0 ? Math.min(100, (effectiveCurrentTime / effectiveDuration) * 100) : 0;
  const bufferedPct =
    effectiveDuration > 0 ? Math.min(100, (effectiveBufferedEnd / effectiveDuration) * 100) : 0;

  const activeSubFile =
    activeSubIndex !== null
      ? (subtitleFiles.find((s) => s.index === activeSubIndex) ?? null)
      : null;

  const activeScreenOption = SCREEN_MODE_OPTIONS.find((o) => o.id === screenMode) ?? {
    id: "fit" as const,
    label: "Fit",
    hint: "Original aspect ratio",
    objectClass: "object-contain",
  };

  const showOverlay = controlsVisible || !isPlaying || anyMenuOpen;

  return (
    <div className="space-y-2">
      {/* Compact External Stream Bar (Mode Switcher + Swarm Stats + Save) */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3.5 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground tabular-nums">
            <span className="font-medium text-foreground">
              {activeFile.ext.toUpperCase() || "VIDEO"}
            </span>
            <span aria-hidden="true">·</span>
            <span>{formatBytes(activeFile.length)}</span>
            {activeFile.webSeedUrl ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-primary">Direct WebSeed</span>
              </>
            ) : (
              session.mode === "p2p" && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {session.peersUnchoked}/{session.peersConnected} active seeders
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{formatSpeed(session.downloadSpeedBps)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{session.progress.toFixed(1)}% cached</span>
                </>
              )
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {videoFiles.length > 1 && (
            <>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                disabled={activeVideoPosition <= 0}
                onClick={() => {
                  const prev = videoFiles[activeVideoPosition - 1];
                  if (prev) onSelectFile(prev);
                }}
              >
                <ChevronLeft className="size-3.5" />
                Prev
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                disabled={activeVideoPosition < 0 || activeVideoPosition >= videoFiles.length - 1}
                onClick={() => {
                  const next = videoFiles[activeVideoPosition + 1];
                  if (next) onSelectFile(next);
                }}
              >
                Next
                <ChevronRight className="size-3.5" />
              </Button>
            </>
          )}

          {session.transcodeAvailable && (
            <div className="inline-flex rounded-md border border-border bg-background/60 p-0.5 text-[11px]">
              {(
                [
                  { id: "direct", label: "Direct" },
                  { id: "remux", label: "Fix audio" },
                  { id: "transcode", label: "Transcode" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => handleModeSwitch(opt.id)}
                  className={cn(
                    "rounded px-2 py-0.5 font-medium whitespace-nowrap transition-colors",
                    streamMode === opt.id
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          <a
            href={buildTorrentStreamUrl(session.infoHash, activeFile.index, { download: true })}
            download={activeFile.name}
            rel="noopener"
            className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background/60 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-secondary whitespace-nowrap"
          >
            <Download className="size-3" />
            Save
          </a>

          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onClose}>
            <X className="size-3.5" />
            Close
          </Button>
        </div>
      </div>

      {/* Cinema Video Player Viewport */}
      <div
        ref={containerRef}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseMove={bumpControls}
        onMouseLeave={() => {
          if (isPlaying && !anyMenuOpen) {
            setControlsVisible(false);
          }
        }}
        className={cn(
          "group relative overflow-hidden rounded-lg border border-border bg-black select-none focus:outline-none",
          isFullscreen ? "h-screen w-screen rounded-none border-0" : "aspect-video w-full",
        )}
      >
        <video
          ref={videoRef}
          key={`${session.infoHash}-${activeFile.index}-${streamMode}-${seekOffset}-${selectedAudioIndex}-${reloadKey}`}
          src={videoSrc}
          autoPlay
          playsInline
          preload="auto"
          crossOrigin="anonymous"
          className={cn("h-full w-full cursor-pointer", activeScreenOption.objectClass)}
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          onLoadStart={() => {
            setIsBuffering(true);
            setPlayerError(null);
          }}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget as VideoWithAudioTracks;
            if (Number.isFinite(v.duration) && v.duration > 0) {
              setRawDuration(v.duration);
            }
            if (streamMode === "direct") {
              setDirectMetaLoaded(true);
              if (pendingDirectSeekRef.current !== null && pendingDirectSeekRef.current > 0) {
                v.currentTime = pendingDirectSeekRef.current;
                pendingDirectSeekRef.current = null;
              }
            }
            if (audioTracks.length === 0 && v.audioTracks && v.audioTracks.length > 0) {
              const nativeList: TorrentAudioTrack[] = [];
              for (let i = 0; i < v.audioTracks.length; i++) {
                const t = v.audioTracks[i];
                if (!t) continue;
                nativeList.push({
                  index: i,
                  codec: null,
                  language: t.language || null,
                  title: t.label || null,
                  channels: null,
                  isDefault: t.enabled,
                });
              }
              setAudioTracks(nativeList);
            }
          }}
          onDurationChange={(e) => {
            const v = e.currentTarget;
            if (Number.isFinite(v.duration) && v.duration > 0) {
              setRawDuration(v.duration);
            }
          }}
          onLoadedData={() => {
            setIsBuffering(false);
            setSlowBuffer(false);
            setPlayerError(null);
            const v = videoRef.current;
            if (v && v.paused) {
              void v.play().catch(() => {
                setAutoplayBlocked(true);
              });
            }
          }}
          onCanPlay={() => {
            setIsBuffering(false);
            setSlowBuffer(false);
            setPlayerError(null);
          }}
          onPlay={() => {
            setIsPlaying(true);
            setAutoplayBlocked(false);
            bumpControls();
          }}
          onPlaying={() => {
            setIsPlaying(true);
            setIsBuffering(false);
            setSlowBuffer(false);
            setAutoplayBlocked(false);
            setPlayerError(null);
          }}
          onPause={() => {
            setIsPlaying(false);
            setControlsVisible(true);
          }}
          onWaiting={() => setIsBuffering(true)}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            setRawCurrentTime(v.currentTime);
            if (v.buffered.length > 0) {
              setBufferedEnd(v.buffered.end(v.buffered.length - 1));
            }
          }}
          onProgress={(e) => {
            const v = e.currentTarget;
            if (v.buffered.length > 0) {
              setBufferedEnd(v.buffered.end(v.buffered.length - 1));
            }
          }}
          onError={() => {
            if (streamMode === "direct" && session.transcodeAvailable) {
              handleModeSwitch("remux");
              return;
            }
            setIsBuffering(false);
            setSlowBuffer(false);
            setIsPlaying(false);
            setPlayerError(
              streamMode === "remux"
                ? "Fast remux could not decode this video codec (such as HEVC/H.265). Click Full transcode below."
                : streamMode === "transcode"
                  ? "Could not stream this video. Wait a moment for active seeders or retry."
                  : "Playback failed or codec is unsupported in this browser.",
            );
          }}
        >
          {activeSubFile && (
            <track
              key={activeSubFile.index}
              kind="subtitles"
              label={activeSubFile.name}
              src={buildTorrentStreamUrl(session.infoHash, activeSubFile.index, { sub: true })}
              default
            />
          )}
        </video>

        {/* Top Cinema Header Overlay ("Now Playing" + Playlist Drawer Toggle) */}
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between bg-gradient-to-b from-black/85 via-black/45 to-transparent px-4 pt-3 pb-8 transition-opacity duration-200",
            showOverlay ? "opacity-100" : "opacity-0",
          )}
        >
          <button
            type="button"
            aria-label="Toggle torrent file list"
            onClick={() => setDrawerOpen((o) => !o)}
            className="pointer-events-auto inline-flex size-8 items-center justify-center rounded-md bg-black/40 text-white/90 transition-colors hover:bg-white/15 hover:text-white"
          >
            <ListVideo className="size-4" />
          </button>

          <div className="min-w-0 flex-1 px-4 text-center">
            <p className="text-[11px] font-medium tracking-wide text-white/70">Now Playing</p>
            <p className="truncate text-sm font-semibold text-white">
              {cleanDisplayTitle(activeFile.name)}
            </p>
          </div>

          <div className="size-8 shrink-0" />
        </div>

        {/* Slide-over Video Playlist Drawer (works in Fullscreen too!) */}
        {drawerOpen && (
          <div className="absolute inset-y-0 left-0 z-30 flex w-72 max-w-[85%] flex-col border-r border-white/10 bg-black/90 backdrop-blur-md">
            <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-2.5">
              <span className="text-xs font-semibold text-white">Videos ({videoFiles.length})</span>
              <button
                type="button"
                aria-label="Close file drawer"
                onClick={() => setDrawerOpen(false)}
                className="rounded p-1 text-white/70 hover:bg-white/10 hover:text-white"
              >
                <X className="size-3.5" />
              </button>
            </div>
            <div className="flex-1 divide-y divide-white/10 overflow-y-auto">
              {videoFiles.map((f) => {
                const selected = f.index === activeFile.index;
                return (
                  <button
                    key={f.index}
                    type="button"
                    onClick={() => {
                      setDrawerOpen(false);
                      onSelectFile(f);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-xs transition-colors",
                      selected
                        ? "bg-primary/25 text-white"
                        : "text-white/80 hover:bg-white/10 hover:text-white",
                    )}
                  >
                    <Film className="size-3.5 shrink-0 text-primary" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{cleanDisplayTitle(f.name)}</p>
                      <p className="font-mono text-[10px] text-white/60 tabular-nums">
                        {f.ext.toUpperCase()} · {formatBytes(f.length)}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Transient OSD Toast (e.g. "Screen: Fill", "Audio: Hindi") */}
        {osdMessage && (
          <div className="pointer-events-none absolute top-14 left-1/2 z-30 -translate-x-1/2 rounded-md border border-white/15 bg-black/80 px-3 py-1 text-xs font-medium text-white shadow-lg">
            {osdMessage}
          </div>
        )}

        {/* Centered Play Button when Autoplay Blocked or Paused without Buffering */}
        {autoplayBlocked && !playerError && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/35">
            <button
              type="button"
              onClick={togglePlay}
              className="flex size-16 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-transform hover:scale-105"
              aria-label="Start playback"
            >
              <Play className="ml-1 size-7 fill-current" />
            </button>
          </div>
        )}

        {/* Buffering Status Overlay */}
        {isBuffering && !playerError && !autoplayBlocked && (
          <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 px-4">
            <span className="inline-flex items-center gap-2 rounded-md border border-white/15 bg-black/80 px-3.5 py-2 text-xs text-white/95">
              <Spinner className="size-4 text-primary" />
              {activeFile.webSeedUrl
                ? "Streaming video…"
                : session.peersUnchoked > 0
                  ? `Buffering from ${session.peersUnchoked} active seeder${session.peersUnchoked === 1 ? "" : "s"} (${formatSpeed(session.downloadSpeedBps)})…`
                  : `Connecting to seeders (${session.peersConnected} connected)…`}
            </span>
            {slowBuffer && (
              <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-md border border-white/15 bg-black/85 px-3 py-2 text-[11px] text-white/85">
                <span>
                  {session.mode === "p2p" && !activeFile.webSeedUrl && session.peersUnchoked === 0
                    ? "Waiting for seeders to unchoke — low-seeder torrents can take longer."
                    : "Still buffering initial video segment."}
                </span>
                {streamMode === "direct" && session.transcodeAvailable && (
                  <button
                    type="button"
                    onClick={() => onChangeMode("remux")}
                    className="rounded bg-primary px-2 py-0.5 font-medium text-primary-foreground hover:opacity-90"
                  >
                    Try fast remux
                  </button>
                )}
                {streamMode !== "direct" && (
                  <button
                    type="button"
                    onClick={() => onChangeMode("direct")}
                    className="rounded bg-primary px-2 py-0.5 font-medium text-primary-foreground hover:opacity-90"
                  >
                    Switch to Direct
                  </button>
                )}
                <button
                  type="button"
                  onClick={onRetry}
                  className="rounded border border-white/25 px-2 py-0.5 font-medium text-white hover:bg-white/10"
                >
                  Retry
                </button>
              </div>
            )}
          </div>
        )}

        {/* Playback Error Overlay */}
        {playerError && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-black/85 px-6 text-center">
            <CircleAlert className="size-7 text-destructive" />
            <div className="max-w-md space-y-1">
              <p className="text-sm font-medium text-white">Playback unavailable</p>
              <p className="text-xs text-white/75">{playerError}</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {streamMode !== "transcode" && session.transcodeAvailable && (
                <Button size="sm" variant="primary" onClick={() => onChangeMode("transcode")}>
                  <Wand2 className="size-3.5" />
                  Full transcode
                </Button>
              )}
              {streamMode !== "direct" && (
                <Button size="sm" variant="secondary" onClick={() => onChangeMode("direct")}>
                  Direct stream
                </Button>
              )}
              <Button size="sm" variant="secondary" onClick={onRetry}>
                <RefreshCw className="size-3.5" />
                Retry
              </Button>
            </div>
          </div>
        )}

        {/* Bottom Cinema Controls Overlay */}
        <div
          className={cn(
            "absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-4 pt-8 pb-3 transition-opacity duration-200",
            showOverlay ? "opacity-100" : "pointer-events-none opacity-0",
          )}
        >
          {/* Interactive Seek Bar with Buffered Progress & Hover Timestamp */}
          <div
            ref={seekBarRef}
            role="slider"
            aria-label="Seek timeline"
            aria-valuemin={0}
            aria-valuemax={Math.floor(effectiveDuration)}
            aria-valuenow={Math.floor(effectiveCurrentTime)}
            tabIndex={0}
            onClick={handleSeekBarClick}
            onMouseMove={handleSeekBarMove}
            onMouseLeave={() => setHoverTime(null)}
            className="group/bar relative mb-2.5 flex h-4 cursor-pointer items-center"
          >
            {hoverTime && effectiveDuration > 0 && (
              <span
                style={{ left: `${Math.max(4, Math.min(96, hoverTime.pct))}%` }}
                className="pointer-events-none absolute -top-7 -translate-x-1/2 rounded bg-black/90 px-1.5 py-0.5 font-mono text-[10px] text-white tabular-nums"
              >
                {formatClock(hoverTime.sec)}
              </span>
            )}
            <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/25 transition-all group-hover/bar:h-1.5">
              <div
                style={{ width: `${bufferedPct}%` }}
                className="absolute inset-y-0 left-0 bg-white/40"
              />
              <div
                style={{ width: `${playedPct}%` }}
                className="absolute inset-y-0 left-0 bg-sky-400"
              />
            </div>
            <div
              style={{ left: `${playedPct}%` }}
              className="pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow transition-transform group-hover/bar:scale-125"
            />
          </div>

          {/* Control Buttons Row */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-white">
            {/* Left Transport Controls */}
            <div className="flex items-center gap-1.5 sm:gap-2.5">
              <button
                type="button"
                aria-label={isPlaying ? "Pause" : "Play"}
                onClick={togglePlay}
                className="inline-flex size-8 items-center justify-center rounded-md text-white transition-colors hover:bg-white/15"
              >
                {isPlaying ? (
                  <Pause className="size-5 fill-current" />
                ) : (
                  <Play className="ml-0.5 size-5 fill-current" />
                )}
              </button>

              <button
                type="button"
                aria-label="Rewind 10 seconds"
                title="Back 10s (←)"
                onClick={() => skipBy(-10)}
                className="relative inline-flex size-8 items-center justify-center rounded-md text-white/90 transition-colors hover:bg-white/15 hover:text-white"
              >
                <RotateCcw className="size-4.5" />
                <span className="absolute text-[8px] font-bold">10</span>
              </button>

              <button
                type="button"
                aria-label="Forward 10 seconds"
                title="Forward 10s (→)"
                onClick={() => skipBy(10)}
                className="relative inline-flex size-8 items-center justify-center rounded-md text-white/90 transition-colors hover:bg-white/15 hover:text-white"
              >
                <RotateCw className="size-4.5" />
                <span className="absolute text-[8px] font-bold">10</span>
              </button>

              {/* Volume */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label={muted || volume === 0 ? "Unmute" : "Mute"}
                  onClick={() => setMuted((m) => !m)}
                  className="inline-flex size-8 items-center justify-center rounded-md text-white/90 transition-colors hover:bg-white/15 hover:text-white"
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="size-4.5" />
                  ) : (
                    <Volume2 className="size-4.5" />
                  )}
                </button>
                <input
                  type="range"
                  aria-label="Volume"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setVolume(next);
                    if (next > 0 && muted) setMuted(false);
                  }}
                  className="hidden h-1 w-16 cursor-pointer accent-sky-400 sm:block"
                />
              </div>

              {/* Timecode */}
              <span className="ml-1 font-mono text-xs text-white/95 tabular-nums whitespace-nowrap">
                {formatClock(effectiveCurrentTime)}
                {effectiveDuration > 0 ? ` / ${formatClock(effectiveDuration)}` : ""}
              </span>
            </div>

            {/* Right Utility Controls */}
            <div className="relative flex items-center gap-1">
              {/* Multiple Audio Track Selector */}
              {audioTracks.length > 0 && (
                <div className="relative">
                  <button
                    type="button"
                    aria-label="Audio tracks"
                    title="Select audio track"
                    onClick={() => {
                      const next = !audioMenuOpen;
                      closeAllMenus();
                      setAudioMenuOpen(next);
                      bumpControls();
                    }}
                    className={cn(
                      "inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-white/15",
                      audioTracks.length > 1 || selectedAudioIndex > 0
                        ? "text-sky-400"
                        : "text-white/85",
                    )}
                  >
                    <AudioLines className="size-4" />
                    <span className="hidden sm:inline">
                      {audioTracks.length > 1 ? `Audio (${audioTracks.length})` : "Audio"}
                    </span>
                  </button>
                  {audioMenuOpen && (
                    <div className="absolute right-0 bottom-10 z-30 w-64 overflow-hidden rounded-md border border-white/15 bg-black/95 py-1 text-xs shadow-xl">
                      <div className="border-b border-white/10 px-3 py-1.5 text-[10px] font-semibold tracking-wider text-white/55 uppercase">
                        Audio Tracks
                      </div>
                      {audioTracks.map((track) => {
                        const selected = selectedAudioIndex === track.index;
                        const chLabel = formatAudioChannels(track.channels);
                        const metaParts = [
                          track.codec ? track.codec.toUpperCase() : null,
                          chLabel,
                          track.isDefault ? "Default" : null,
                        ].filter(Boolean);
                        return (
                          <button
                            key={track.index}
                            type="button"
                            onClick={() => selectAudioTrack(track)}
                            className={cn(
                              "flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-white/10",
                              selected ? "text-sky-400" : "text-white/85",
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-medium">{formatAudioTrackLabel(track)}</p>
                              {metaParts.length > 0 && (
                                <p className="font-mono text-[10px] text-white/55 tabular-nums">
                                  {metaParts.join(" · ")}
                                </p>
                              )}
                            </div>
                            {selected && <Check className="size-3.5 shrink-0 text-sky-400" />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Subtitles Selector (on-demand so subtitles never slow initial video startup) */}
              {subtitleFiles.length > 0 && (
                <div className="relative">
                  <button
                    type="button"
                    aria-label="Subtitles"
                    title="Subtitles"
                    onClick={() => {
                      const next = !subMenuOpen;
                      closeAllMenus();
                      setSubMenuOpen(next);
                      bumpControls();
                    }}
                    className={cn(
                      "inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-white/15",
                      activeSubIndex !== null ? "text-sky-400" : "text-white/85",
                    )}
                  >
                    <Subtitles className="size-4" />
                  </button>
                  {subMenuOpen && (
                    <div className="absolute right-0 bottom-10 z-30 w-56 overflow-hidden rounded-md border border-white/15 bg-black/95 py-1 text-xs shadow-xl">
                      <button
                        type="button"
                        onClick={() => {
                          setActiveSubIndex(null);
                          setSubMenuOpen(false);
                        }}
                        className={cn(
                          "flex w-full items-center justify-between px-3 py-1.5 text-left hover:bg-white/10",
                          activeSubIndex === null ? "font-semibold text-sky-400" : "text-white/85",
                        )}
                      >
                        <span>Off</span>
                        {activeSubIndex === null && <Check className="size-3.5 text-sky-400" />}
                      </button>
                      {subtitleFiles.map((sub) => (
                        <button
                          key={sub.index}
                          type="button"
                          onClick={() => {
                            setActiveSubIndex(sub.index);
                            setSubMenuOpen(false);
                          }}
                          className={cn(
                            "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-white/10",
                            activeSubIndex === sub.index
                              ? "font-semibold text-sky-400"
                              : "text-white/85",
                          )}
                        >
                          <span className="truncate">{sub.name}</span>
                          {activeSubIndex === sub.index && (
                            <Check className="size-3.5 shrink-0 text-sky-400" />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Screen Fit / Fill / Stretch Mode */}
              <div className="relative">
                <button
                  type="button"
                  aria-label={`Screen mode: ${activeScreenOption.label}`}
                  title={`Screen: ${activeScreenOption.label} (A)`}
                  onClick={() => {
                    const next = !screenMenuOpen;
                    closeAllMenus();
                    setScreenMenuOpen(next);
                    bumpControls();
                  }}
                  className={cn(
                    "inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-white/15",
                    screenMode !== "fit" ? "text-sky-400" : "text-white/90",
                  )}
                >
                  <Scaling className="size-4" />
                  <span>{activeScreenOption.label}</span>
                </button>
                {screenMenuOpen && (
                  <div className="absolute right-0 bottom-10 z-30 w-52 overflow-hidden rounded-md border border-white/15 bg-black/95 py-1 text-xs shadow-xl">
                    <div className="border-b border-white/10 px-3 py-1.5 text-[10px] font-semibold tracking-wider text-white/55 uppercase">
                      Screen Scaling (A)
                    </div>
                    {SCREEN_MODE_OPTIONS.map((opt) => {
                      const selected = screenMode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => selectScreenMode(opt.id)}
                          className={cn(
                            "flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-white/10",
                            selected ? "text-sky-400" : "text-white/85",
                          )}
                        >
                          <div className="min-w-0">
                            <p className="font-medium">{opt.label}</p>
                            <p className="text-[10px] text-white/55">{opt.hint}</p>
                          </div>
                          {selected && <Check className="size-3.5 shrink-0 text-sky-400" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Playback Speed */}
              <div className="relative">
                <button
                  type="button"
                  aria-label="Playback speed"
                  onClick={() => {
                    const next = !speedMenuOpen;
                    closeAllMenus();
                    setSpeedMenuOpen(next);
                    bumpControls();
                  }}
                  className="inline-flex h-8 items-center rounded-md px-2 font-mono text-xs text-white/90 tabular-nums transition-colors hover:bg-white/15"
                >
                  {playbackRate}x
                </button>
                {speedMenuOpen && (
                  <div className="absolute right-0 bottom-10 z-30 w-24 overflow-hidden rounded-md border border-white/15 bg-black/95 py-1 text-xs shadow-xl">
                    {SPEED_OPTIONS.map((spd) => (
                      <button
                        key={spd}
                        type="button"
                        onClick={() => {
                          setPlaybackRate(spd);
                          setSpeedMenuOpen(false);
                        }}
                        className={cn(
                          "block w-full px-3 py-1.5 text-left font-mono tabular-nums hover:bg-white/10",
                          playbackRate === spd ? "font-semibold text-sky-400" : "text-white/85",
                        )}
                      >
                        {spd}x
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Picture-in-Picture */}
              <button
                type="button"
                aria-label="Picture in Picture"
                onClick={togglePip}
                className="hidden size-8 items-center justify-center rounded-md text-white/85 transition-colors hover:bg-white/15 hover:text-white sm:inline-flex"
              >
                <PictureInPicture2 className="size-4" />
              </button>

              {/* Fullscreen */}
              <button
                type="button"
                aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
                onClick={toggleFullscreen}
                className="inline-flex size-8 items-center justify-center rounded-md text-white/90 transition-colors hover:bg-white/15 hover:text-white"
              >
                {isFullscreen ? (
                  <Minimize className="size-4.5" />
                ) : (
                  <Maximize className="size-4.5" />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

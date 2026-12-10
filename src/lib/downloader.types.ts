export type DownloadFormatKind = "video" | "audio";

export type VideoFormatOption = {
  /** Unique client key for React lists and selection. */
  key: string;
  /** Safe yt-dlp format selector passed to /api/public/download. */
  formatId: string;
  /** Whether this option downloads video+audio or audio-only. */
  kind: DownloadFormatKind;
  /** Primary display label, e.g. "1080p · Full HD", "720p · HD", "Audio · MP3". */
  qualityLabel: string;
  /** Secondary technical detail, e.g. "MP4 · H.264 + AAC · Instant stream". */
  detail: string;
  /** Resolution height in pixels when applicable (0 for audio-only). */
  height: number;
  /** Resolution width in pixels when applicable. */
  width?: number;
  /** Frames per second when known. */
  fps?: number;
  /** Output file extension (whitelisted: mp4, webm, mkv, mp3, m4a, opus, ts). */
  ext: "mp4" | "webm" | "mkv" | "mp3" | "m4a" | "opus" | "ts";
  /** Approximate or exact file size in bytes when reported by the source. */
  sizeBytes?: number;
  /** Audio/total bitrate in kbps when known. */
  bitrateKbps?: number;
  /** True when the server will automatically merge separate video+audio tracks via ffmpeg. */
  needsMerge: boolean;
  /** True when this is the recommended default option. */
  recommended?: boolean;
  /**
   * Server-issued token for direct progressive HTTP(S) streams that can be
   * streamed immediately to the browser without waiting for server disk assembly.
   */
  directToken?: string;
};

export type VideoInspectResult = {
  /** Normalized original URL submitted by the user. */
  url: string;
  /** Canonical webpage URL reported by the extractor. */
  webpageUrl: string;
  /** Clean video title. */
  title: string;
  /** Channel / uploader / creator name when available. */
  uploader?: string;
  /** Human-readable site or extractor name (e.g. "YouTube", "PornHub", "XVideos"). */
  site: string;
  /** Duration in seconds when available. */
  durationSec?: number;
  /** Validated http(s) thumbnail URL when available. */
  thumbnail?: string;
  /** Ordered list of resolution and audio download options. */
  formats: VideoFormatOption[];
  /** True when the site requires browser cookies from this server IP to list streams. */
  requiresAuth?: boolean;
  /** Plain-language guidance when requiresAuth is true. */
  authNotice?: string;
};

export type PreparedDownloadMeta = {
  token: string;
  filename: string;
  sizeBytes?: number;
  contentType: string;
  instant?: boolean;
};

export type DownloadJobStage =
  | "starting"
  | "downloading"
  | "merging"
  | "converting"
  | "verifying"
  | "ready"
  | "error"
  | "cancelled";

export type DownloadJobStatus = {
  jobId: string;
  status: "running" | "ready" | "error" | "cancelled";
  stage: DownloadJobStage;
  /** 0..100 when measurable, undefined when indeterminate. */
  percent?: number;
  /** Human-readable transfer speed, e.g. "14.2 MiB/s". */
  speed?: string;
  /** Human-readable ETA, e.g. "00:04". */
  eta?: string;
  /** Ready download payload once status === "ready". */
  download?: PreparedDownloadMeta;
  /** Error message once status === "error". */
  error?: string;
};

export type StartDownloadResponse =
  | {
      ready: true;
      download: PreparedDownloadMeta;
    }
  | {
      ready: false;
      jobId: string;
    };

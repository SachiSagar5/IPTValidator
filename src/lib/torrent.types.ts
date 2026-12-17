export type TorrentFileKind = "video" | "audio" | "subtitle" | "other";

export type TorrentFileInfo = {
  /** Zero-based index inside the torrent file list. */
  index: number;
  /** Basename of the file. */
  name: string;
  /** Sanitized relative path inside the torrent (forward slashes). */
  path: string;
  /** File size in bytes. */
  length: number;
  /** Byte offset from the start of the torrent payload. */
  offset: number;
  /** Lowercase file extension without leading dot (e.g. "mp4", "mkv"). */
  ext: string;
  /** Media classification for filtering & playback UI. */
  kind: TorrentFileKind;
  /** Best-effort MIME type for HTTP streaming. */
  mimeType: string;
  /** True when standard browsers usually play this container natively. */
  browserPlayable: boolean;
  /** True when the file is a video container that may need FFmpeg remux/transcode (e.g. mkv/avi/wmv). */
  mayNeedTranscode: boolean;
  /** Optional validated HTTP WebSeed URL if the torrent provides url-list / ws= mirrors. */
  webSeedUrl?: string;
};

export type TorrentSessionStatus = "fetching-metadata" | "ready" | "error";
export type TorrentRuntimeMode = "p2p" | "webseed" | "metadata-only";

export type TorrentSessionSnapshot = {
  /** Lowercase 40-char hex SHA-1 BitTorrent infoHash. */
  infoHash: string;
  /** Display name from torrent metadata or magnet `dn` parameter. */
  name: string;
  /** Current lifecycle state. */
  status: TorrentSessionStatus;
  /** Active transport mode (full P2P BitTorrent, HTTP WebSeed, or metadata-only edge fallback). */
  mode: TorrentRuntimeMode;
  /** Total payload size across all files in bytes (0 until metadata arrives). */
  totalSize: number;
  /** Piece size in bytes (0 until metadata arrives). */
  pieceLength: number;
  /** Total number of pieces in the torrent. */
  pieceCount: number;
  /** Count of SHA-1 verified pieces downloaded so far. */
  downloadedPieces: number;
  /** Overall download progress 0..100. */
  progress: number;
  /** Current download throughput in bytes/sec. */
  downloadSpeedBps: number;
  /** Number of currently connected BitTorrent peers. */
  peersConnected: number;
  /** Number of connected peers that have unchoked us and can send video data. */
  peersUnchoked: number;
  /** Total distinct public peers discovered via DHT, trackers, and PEX. */
  peersKnown: number;
  /** Files inside the torrent (empty while fetching metadata). */
  files: TorrentFileInfo[];
  /** Count of video files inside the torrent. */
  videoCount: number;
  /** Count of subtitle files (.srt, .vtt) inside the torrent. */
  subtitleCount: number;
  /** Number of trackers configured for this torrent. */
  trackersCount: number;
  /** True when server-side FFmpeg live remux/transcode is available. */
  transcodeAvailable: boolean;
  /** Optional plain-language status or guidance notice. */
  notice?: string;
  /** Error message when status === "error". */
  error?: string;
  /** Unix timestamp (ms) of this snapshot. */
  updatedAt: number;
};

export type ParsedMagnetUri = {
  /** Normalized 40-char lowercase hex SHA-1 infoHash. */
  infoHash: string;
  /** Original magnet URI string. */
  raw: string;
  /** Optional display name (`dn`). */
  name?: string;
  /** Tracker URLs (`tr`). */
  trackers: string[];
  /** HTTP WebSeed URLs (`ws` / `as`). */
  webSeeds: string[];
  /** Optional exact `.torrent` source URL (`xs`). */
  exactSource?: string;
};

export type TorrentStreamMode = "direct" | "remux" | "transcode";

export type TorrentAudioTrack = {
  /** Zero-based index among embedded audio streams (passed as &audio=<index>). */
  index: number;
  /** Audio codec (e.g., "aac", "ac3", "eac3", "dts", "opus"). */
  codec: string | null;
  /** ISO language code from container metadata (e.g., "eng", "hin", "jpn"). */
  language: string | null;
  /** Track title from container metadata (e.g., "Hindi 5.1", "Director Commentary"). */
  title: string | null;
  /** Number of audio channels (e.g., 2, 6). */
  channels: number | null;
  /** Whether the container marks this stream as default. */
  isDefault: boolean;
};

export type TorrentMediaProbe = {
  durationSec: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  audioTracks: TorrentAudioTrack[];
};

export function buildTorrentStreamUrl(
  infoHash: string,
  fileIndex: number,
  options?: {
    mode?: TorrentStreamMode;
    startSec?: number;
    audioIndex?: number;
    download?: boolean;
    sub?: boolean;
    probe?: boolean;
  },
): string {
  const params = new URLSearchParams({
    infoHash,
    file: String(fileIndex),
  });
  if (options?.mode === "remux") params.set("remux", "1");
  if (options?.mode === "transcode") params.set("transcode", "1");
  if (options?.startSec && options.startSec > 0) {
    params.set("start", String(Math.floor(options.startSec)));
  }
  if (options?.audioIndex !== undefined && options.audioIndex >= 0) {
    params.set("audio", String(options.audioIndex));
  }
  if (options?.download) params.set("download", "1");
  if (options?.sub) params.set("sub", "1");
  if (options?.probe) params.set("probe", "1");
  return `/api/public/torrent?${params.toString()}`;
}

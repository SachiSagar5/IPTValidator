/**
 * 100% Web-Standard (Cloudflare Workers / unenv / Node / Bun) Torrent Parser,
 * Bencode Codec, File Classifier, HTTP Metadata Resolver, and Subtitle Converter.
 *
 * Zero Node-only dependencies (no net, no dgram, no fs, no child_process).
 */

import {
  assertPublicUrlSyntax,
  DEFAULT_BROWSER_UA,
  safeEdgeFetch,
  type UrlValidator,
} from "./downloader.edge";
import type { ParsedMagnetUri, TorrentFileInfo, TorrentFileKind } from "./torrent.types";

const HEX_40_RE = /^[a-f0-9]{40}$/i;
const BASE32_32_RE = /^[a-z2-7]{32}$/i;

const VIDEO_EXTS = new Set([
  "mp4",
  "m4v",
  "webm",
  "mkv",
  "mov",
  "avi",
  "wmv",
  "flv",
  "ts",
  "m2ts",
  "mts",
  "ogv",
  "ogg",
  "3gp",
  "mpeg",
  "mpg",
]);

const NATIVE_VIDEO_EXTS = new Set(["mp4", "m4v", "webm", "mov", "ogv"]);
const TRANSCODE_LIKELY_EXTS = new Set([
  "mkv",
  "avi",
  "wmv",
  "flv",
  "ts",
  "m2ts",
  "mts",
  "mpeg",
  "mpg",
  "3gp",
]);
const AUDIO_EXTS = new Set(["mp3", "m4a", "aac", "flac", "wav", "opus", "ogg"]);
const SUBTITLE_EXTS = new Set(["srt", "vtt"]);

const MAX_TORRENT_BYTES = 8 * 1024 * 1024;
const MAX_TORRENT_FILES = 5000;

export const DEFAULT_PUBLIC_TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://tracker.bittor.pw:1337/announce",
  "udp://public.popcorn-tracker.org:6969/announce",
  "udp://exodus.desync.com:6969/announce",
  "udp://tracker.tiny-vps.com:6969/announce",
  "udp://open.demonii.com:1337/announce",
  "https://tracker.tamersunion.org:443/announce",
  "http://tracker.opentrackr.org:1337/announce",
];

// ── InfoHash & Magnet Parsing ────────────────────────────────────────────────

function base32ToHex(base32: string): string | null {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = base32.toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < clean.length; i++) {
    const idx = alphabet.indexOf(clean[i]!);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length !== 20) return null;
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function normalizeInfoHash(raw: string): string | null {
  const trimmed = raw.trim();
  if (HEX_40_RE.test(trimmed)) return trimmed.toLowerCase();
  if (BASE32_32_RE.test(trimmed)) return base32ToHex(trimmed);
  return null;
}

export function isValidInfoHash(raw: string): boolean {
  return HEX_40_RE.test(raw.trim());
}

function sanitizePublicTrackerUrl(raw: string): string | null {
  const clean = raw.trim();
  if (!clean) return null;
  if (/^https?:\/\//i.test(clean)) {
    try {
      return assertPublicUrlSyntax(clean).toString();
    } catch {
      return null;
    }
  }
  if (/^udp:\/\//i.test(clean)) {
    try {
      // Reuse the same public-host / non-private-IP validation on udp:// trackers
      assertPublicUrlSyntax(clean.replace(/^udp:/i, "http:"));
      return clean;
    } catch {
      return null;
    }
  }
  return null;
}

export function parseMagnetUri(rawInput: string): ParsedMagnetUri {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 16_384) {
    throw new Error("Paste a valid magnet:? link or 40-character infoHash.");
  }

  // Allow pasting a raw 40-hex or 32-base32 infoHash directly for convenience.
  const bareHash = normalizeInfoHash(trimmed);
  if (bareHash) {
    return {
      infoHash: bareHash,
      raw: `magnet:?xt=urn:btih:${bareHash}`,
      trackers: [...DEFAULT_PUBLIC_TRACKERS],
      webSeeds: [],
    };
  }

  if (!/^magnet:\?/i.test(trimmed)) {
    throw new Error('Magnet link must start with "magnet:?" (or paste a 40-character infoHash).');
  }

  const query = trimmed.slice(trimmed.indexOf("?") + 1);
  const params = new URLSearchParams(query);

  let infoHash: string | null = null;
  for (const xt of params.getAll("xt")) {
    const m = /^urn:btih:([a-z0-9]+)$/i.exec(xt.trim());
    if (m?.[1]) {
      const normalized = normalizeInfoHash(m[1]);
      if (normalized) {
        infoHash = normalized;
        break;
      }
    }
  }

  if (!infoHash) {
    throw new Error(
      "Could not find a valid BitTorrent v1 infoHash (xt=urn:btih:...) in that magnet link.",
    );
  }

  const name = params.get("dn")?.trim() || undefined;
  const trackers: string[] = [];
  const seenTrackers = new Set<string>();
  for (const tr of [...params.getAll("tr"), ...DEFAULT_PUBLIC_TRACKERS]) {
    const safeTracker = sanitizePublicTrackerUrl(tr);
    if (!safeTracker || seenTrackers.has(safeTracker)) continue;
    seenTrackers.add(safeTracker);
    trackers.push(safeTracker);
    if (trackers.length >= 28) break;
  }

  const webSeeds: string[] = [];
  const seenWs = new Set<string>();
  for (const ws of [...params.getAll("ws"), ...params.getAll("as")]) {
    const clean = ws.trim();
    if (!clean || seenWs.has(clean)) continue;
    try {
      const u = assertPublicUrlSyntax(clean);
      seenWs.add(u.toString());
      webSeeds.push(u.toString());
      if (webSeeds.length >= 6) break;
    } catch {
      // skip invalid or non-public webseed
    }
  }

  let exactSource: string | undefined;
  const xs = params.get("xs")?.trim();
  if (xs) {
    try {
      exactSource = assertPublicUrlSyntax(xs).toString();
    } catch {
      exactSource = undefined;
    }
  }

  return {
    infoHash,
    raw: trimmed,
    ...(name ? { name } : {}),
    trackers,
    webSeeds,
    ...(exactSource ? { exactSource } : {}),
  };
}

// ── Pure-JS Bencode Decoder (tracks exact `info` byte span for SHA-1) ────────

export type BencodeValue = number | Uint8Array | BencodeValue[] | { [key: string]: BencodeValue };

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export function bytesToUtf8(val: unknown): string {
  if (val instanceof Uint8Array) return textDecoder.decode(val);
  if (typeof val === "string") return val;
  return "";
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(hex.length / 2);
  const out = new Uint8Array(buf);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function sha1Bytes(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-1", copy);
  return new Uint8Array(digest);
}

export async function sha1Hex(data: Uint8Array): Promise<string> {
  return bytesToHex(await sha1Bytes(data));
}

export function bdecodeWithInfoSpan(buf: Uint8Array): {
  value: BencodeValue;
  infoSlice?: Uint8Array;
} {
  let pos = 0;
  let infoStart = -1;
  let infoEnd = -1;

  const readByte = (): number => {
    if (pos >= buf.length) throw new Error("Unexpected end of bencode data.");
    return buf[pos++]!;
  };

  const parse = (depth: number): BencodeValue => {
    if (depth > 32) throw new Error("Bencode nesting too deep.");
    if (pos >= buf.length) throw new Error("Unexpected end of bencode data.");
    const ch = buf[pos]!;

    // Integer: i<number>e
    if (ch === 0x69) {
      pos++;
      const start = pos;
      while (pos < buf.length && buf[pos] !== 0x65) pos++;
      if (pos >= buf.length) throw new Error("Unterminated bencode integer.");
      const numStr = textDecoder.decode(buf.subarray(start, pos));
      pos++; // consume 'e'
      const num = Number(numStr);
      if (!Number.isFinite(num)) throw new Error("Invalid bencode integer.");
      return num;
    }

    // List: l<items>e
    if (ch === 0x6c) {
      pos++;
      const list: BencodeValue[] = [];
      while (pos < buf.length && buf[pos] !== 0x65) {
        list.push(parse(depth + 1));
      }
      if (readByte() !== 0x65) throw new Error("Unterminated bencode list.");
      return list;
    }

    // Dict: d<key><val>...e
    if (ch === 0x64) {
      pos++;
      const dict: Record<string, BencodeValue> = Object.create(null) as Record<
        string,
        BencodeValue
      >;
      while (pos < buf.length && buf[pos] !== 0x65) {
        const keyVal = parse(depth + 1);
        if (!(keyVal instanceof Uint8Array)) throw new Error("Bencode dict key must be bytes.");
        const key = textDecoder.decode(keyVal);
        const valStart = pos;
        const val = parse(depth + 1);
        const valEnd = pos;
        if (depth === 0 && key === "info" && infoStart === -1) {
          infoStart = valStart;
          infoEnd = valEnd;
        }
        if (key !== "__proto__" && key !== "constructor" && key !== "prototype") {
          dict[key] = val;
        }
      }
      if (readByte() !== 0x65) throw new Error("Unterminated bencode dict.");
      return dict;
    }

    // Byte string: <len>:<bytes>
    if (ch >= 0x30 && ch <= 0x39) {
      const start = pos;
      while (pos < buf.length && buf[pos] !== 0x3a) pos++;
      if (pos >= buf.length) throw new Error("Unterminated bencode string length.");
      const len = Number(textDecoder.decode(buf.subarray(start, pos)));
      if (!Number.isInteger(len) || len < 0 || pos + 1 + len > buf.length) {
        throw new Error("Invalid bencode string length.");
      }
      pos++; // consume ':'
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      return slice;
    }

    throw new Error(`Unexpected bencode token 0x${ch.toString(16)} at offset ${pos}.`);
  };

  const value = parse(0);
  const infoSlice =
    infoStart >= 0 && infoEnd > infoStart ? buf.subarray(infoStart, infoEnd) : undefined;
  return { value, ...(infoSlice ? { infoSlice } : {}) };
}

// ── File Classification & MIME Helpers ───────────────────────────────────────

export function classifyTorrentFile(rawPath: string): {
  ext: string;
  kind: TorrentFileKind;
  mimeType: string;
  browserPlayable: boolean;
  mayNeedTranscode: boolean;
} {
  const base = rawPath.split("/").pop() ?? rawPath;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";

  if (VIDEO_EXTS.has(ext)) {
    const mimeMap: Record<string, string> = {
      mp4: "video/mp4",
      m4v: "video/mp4",
      webm: "video/webm",
      mkv: "video/x-matroska",
      mov: "video/quicktime",
      avi: "video/x-msvideo",
      wmv: "video/x-ms-wmv",
      flv: "video/x-flv",
      ts: "video/mp2t",
      m2ts: "video/mp2t",
      mts: "video/mp2t",
      ogv: "video/ogg",
      ogg: "video/ogg",
      "3gp": "video/3gpp",
      mpeg: "video/mpeg",
      mpg: "video/mpeg",
    };
    return {
      ext,
      kind: "video",
      mimeType: mimeMap[ext] ?? "video/mp4",
      browserPlayable: NATIVE_VIDEO_EXTS.has(ext),
      mayNeedTranscode: TRANSCODE_LIKELY_EXTS.has(ext),
    };
  }

  if (AUDIO_EXTS.has(ext)) {
    const mimeMap: Record<string, string> = {
      mp3: "audio/mpeg",
      m4a: "audio/mp4",
      aac: "audio/aac",
      flac: "audio/flac",
      wav: "audio/wav",
      opus: "audio/ogg",
      ogg: "audio/ogg",
    };
    return {
      ext,
      kind: "audio",
      mimeType: mimeMap[ext] ?? "audio/mpeg",
      browserPlayable:
        ext === "mp3" || ext === "m4a" || ext === "wav" || ext === "ogg" || ext === "aac",
      mayNeedTranscode: false,
    };
  }

  if (SUBTITLE_EXTS.has(ext)) {
    return {
      ext,
      kind: "subtitle",
      mimeType: ext === "vtt" ? "text/vtt; charset=utf-8" : "text/plain; charset=utf-8",
      browserPlayable: true,
      mayNeedTranscode: false,
    };
  }

  return {
    ext,
    kind: "other",
    mimeType: "application/octet-stream",
    browserPlayable: false,
    mayNeedTranscode: false,
  };
}

function sanitizePathSegment(raw: string): string {
  const cleaned = raw
    .replace(/[\0\r\n\t]/g, " ")
    .replace(/[\\/]+/g, "_")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "file";
  return cleaned.slice(0, 180);
}

function resolveWebSeedUrl(
  webSeeds: string[],
  isMultiFile: boolean,
  torrentName: string,
  relPath: string,
): string | undefined {
  const seed = webSeeds[0];
  if (!seed) return undefined;
  try {
    const base = assertPublicUrlSyntax(seed).toString();
    const encodedRel = relPath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    if (!isMultiFile) {
      if (base.endsWith("/")) {
        return `${base}${encodeURIComponent(torrentName)}`;
      }
      return base;
    }
    const prefix = base.endsWith("/") ? base : `${base}/`;
    const encName = encodeURIComponent(torrentName);
    if (prefix.endsWith(`/${encName}/`)) {
      return `${prefix}${encodedRel}`;
    }
    return `${prefix}${encName}/${encodedRel}`;
  } catch {
    return undefined;
  }
}

export type ParsedTorrentMetadata = {
  infoHash: string;
  name: string;
  pieceLength: number;
  /** Concatenated 20-byte SHA-1 hashes for every piece. */
  pieces: Uint8Array;
  pieceCount: number;
  totalSize: number;
  files: TorrentFileInfo[];
  trackers: string[];
  webSeeds: string[];
};

/**
 * Parses either a complete `.torrent` file buffer OR a raw BEP-9 `info` dictionary
 * buffer. Computes and verifies the exact SHA-1 `infoHash`.
 */
export async function parseTorrentMetadata(
  rawBytes: Uint8Array,
  options?: { expectedInfoHash?: string; extraWebSeeds?: string[]; extraTrackers?: string[] },
): Promise<ParsedTorrentMetadata> {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_TORRENT_BYTES) {
    throw new Error("Torrent metadata is empty or exceeds the 8 MB limit.");
  }

  const decoded = bdecodeWithInfoSpan(rawBytes);
  const root = decoded.value;
  if (!root || typeof root !== "object" || Array.isArray(root) || root instanceof Uint8Array) {
    throw new Error("Invalid torrent metadata format.");
  }

  const rootDict = root as Record<string, BencodeValue>;
  let infoDict: Record<string, BencodeValue>;
  let rawInfoBytes: Uint8Array;

  if (
    rootDict["info"] &&
    typeof rootDict["info"] === "object" &&
    !Array.isArray(rootDict["info"]) &&
    !(rootDict["info"] instanceof Uint8Array) &&
    decoded.infoSlice
  ) {
    infoDict = rootDict["info"] as Record<string, BencodeValue>;
    rawInfoBytes = decoded.infoSlice;
  } else if (
    rootDict["pieces"] instanceof Uint8Array &&
    typeof rootDict["piece length"] === "number"
  ) {
    // Raw `info` dictionary from BEP-9 ut_metadata
    infoDict = rootDict;
    rawInfoBytes = rawBytes;
  } else {
    throw new Error("Torrent metadata is missing the required info dictionary.");
  }

  const infoHash = await sha1Hex(rawInfoBytes);
  if (options?.expectedInfoHash && infoHash !== options.expectedInfoHash.toLowerCase()) {
    throw new Error("Torrent metadata hash mismatch.");
  }

  const pieceLength = infoDict["piece length"];
  const pieces = infoDict["pieces"];
  if (typeof pieceLength !== "number" || !Number.isInteger(pieceLength) || pieceLength < 1024) {
    throw new Error("Invalid torrent piece length.");
  }
  if (!(pieces instanceof Uint8Array) || pieces.byteLength === 0 || pieces.byteLength % 20 !== 0) {
    throw new Error("Invalid torrent piece hashes.");
  }

  const rawName = bytesToUtf8(infoDict["name.utf-8"] ?? infoDict["name"]).trim();
  const torrentName = sanitizePathSegment(rawName || infoHash.slice(0, 12));

  // Extract trackers & WebSeeds from full `.torrent` wrapper if present
  const trackerSet = new Set<string>();
  const addTracker = (raw: string) => {
    const safeTracker = sanitizePublicTrackerUrl(raw);
    if (safeTracker) trackerSet.add(safeTracker);
  };
  for (const tr of options?.extraTrackers ?? []) addTracker(tr);
  addTracker(bytesToUtf8(rootDict["announce"]));
  if (Array.isArray(rootDict["announce-list"])) {
    for (const tier of rootDict["announce-list"]) {
      if (Array.isArray(tier)) {
        for (const item of tier) {
          addTracker(bytesToUtf8(item));
        }
      }
    }
  }

  const webSeedSet = new Set<string>();
  const addWebSeed = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    try {
      webSeedSet.add(assertPublicUrlSyntax(clean).toString());
    } catch {
      // ignore non-public webseed
    }
  };
  for (const ws of options?.extraWebSeeds ?? []) addWebSeed(ws);
  const urlList = rootDict["url-list"];
  if (urlList instanceof Uint8Array) {
    addWebSeed(bytesToUtf8(urlList));
  } else if (Array.isArray(urlList)) {
    for (const item of urlList) addWebSeed(bytesToUtf8(item));
  }
  const webSeeds = [...webSeedSet];

  const files: TorrentFileInfo[] = [];
  let offset = 0;

  if (Array.isArray(infoDict["files"])) {
    const rawFiles = infoDict["files"].slice(0, MAX_TORRENT_FILES);
    for (const entry of rawFiles) {
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        entry instanceof Uint8Array
      ) {
        continue;
      }
      const fDict = entry as Record<string, BencodeValue>;
      const len = fDict["length"];
      const pathArr = fDict["path.utf-8"] ?? fDict["path"];
      if (typeof len !== "number" || !Number.isFinite(len) || len < 0 || !Array.isArray(pathArr)) {
        continue;
      }
      const segments = pathArr.map((seg) => sanitizePathSegment(bytesToUtf8(seg))).filter(Boolean);
      if (segments.length === 0) continue;
      // Skip BEP-47 padding files
      if (segments[0]?.startsWith(".pad")) {
        offset += len;
        continue;
      }
      const relPath = segments.join("/");
      const name = segments[segments.length - 1] ?? "file";
      const cls = classifyTorrentFile(relPath);
      const webSeedUrl = resolveWebSeedUrl(webSeeds, true, torrentName, relPath);

      files.push({
        index: files.length,
        name,
        path: relPath,
        length: len,
        offset,
        ...cls,
        ...(webSeedUrl ? { webSeedUrl } : {}),
      });
      offset += len;
    }
  } else if (typeof infoDict["length"] === "number" && Number.isFinite(infoDict["length"])) {
    const len = infoDict["length"];
    const cls = classifyTorrentFile(torrentName);
    const webSeedUrl = resolveWebSeedUrl(webSeeds, false, torrentName, torrentName);
    files.push({
      index: 0,
      name: torrentName,
      path: torrentName,
      length: len,
      offset: 0,
      ...cls,
      ...(webSeedUrl ? { webSeedUrl } : {}),
    });
    offset = len;
  } else {
    throw new Error("Torrent metadata did not list any files.");
  }

  return {
    infoHash,
    name: torrentName,
    pieceLength,
    pieces: new Uint8Array(pieces),
    pieceCount: pieces.byteLength / 20,
    totalSize: offset,
    files,
    trackers: [...trackerSet].slice(0, 32),
    webSeeds,
  };
}

// ── Fast HTTP `.torrent` Metadata Lookup (Works on Both Edge & Node!) ────────

export async function fetchHttpTorrentMetadata(
  parsed: ParsedMagnetUri,
  validateUrl: UrlValidator = async (u) => assertPublicUrlSyntax(u),
): Promise<ParsedTorrentMetadata | null> {
  const hashUpper = parsed.infoHash.toUpperCase();
  const candidates: string[] = [];
  if (parsed.exactSource) candidates.push(parsed.exactSource);
  candidates.push(
    `https://itorrents.org/torrent/${hashUpper}.torrent`,
    `https://btcache.me/torrent/${hashUpper}`,
    `https://torrage.info/torrent.php?h=${hashUpper}`,
  );

  for (const rawUrl of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_500);
    try {
      const validated = await validateUrl(rawUrl);
      const res = await safeEdgeFetch(
        validated,
        {
          method: "GET",
          headers: {
            "user-agent": DEFAULT_BROWSER_UA,
            accept: "application/x-bittorrent,application/octet-stream,*/*",
          },
          signal: controller.signal,
        },
        validateUrl,
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength < 64 || buf.byteLength > MAX_TORRENT_BYTES || buf[0] !== 0x64) {
        continue;
      }
      return await parseTorrentMetadata(buf, {
        expectedInfoHash: parsed.infoHash,
        extraWebSeeds: parsed.webSeeds,
        extraTrackers: parsed.trackers,
      });
    } catch {
      // try next mirror
    } finally {
      clearTimeout(timer);
    }
  }

  return null;
}

// ── Subtitle SRT -> WebVTT Converter ─────────────────────────────────────────

export function srtToWebVtt(raw: string): string {
  const clean = raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (/^WEBVTT\b/i.test(clean)) return clean;
  const converted = clean.replace(
    /(\d{1,2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}),(\d{3})/g,
    "$1.$2 --> $3.$4",
  );
  return `WEBVTT\n\n${converted}\n`;
}

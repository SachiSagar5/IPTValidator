/**
 * 100% Web-Standard (Cloudflare Workers / unenv / Node / Bun) Video Extractor
 * and Streaming Engine.
 *
 * Zero Node-only dependencies (no child_process, no fs, no os, no dns).
 * Used automatically whenever the server runs in an edge/serverless runtime
 * (e.g. Cloudflare Workers via nitro cloudflare-module) and as a fast-path
 * extractor for direct MP4/WebM, HLS (.m3u8), Pornhub, XVideos, XNXX, Vimeo,
 * Dailymotion, Reddit, YouTube, and generic HTML5 video pages.
 */

import type { VideoFormatOption, VideoInspectResult } from "./downloader.types";

export type AllowedExt = "mp4" | "webm" | "mkv" | "mp3" | "m4a" | "opus" | "ts";

export const ALLOWED_EXTS = new Set<AllowedExt>(["mp4", "webm", "mkv", "mp3", "m4a", "opus", "ts"]);

export const DEFAULT_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const ALLOWED_UPSTREAM_HEADERS = new Set([
  "user-agent",
  "referer",
  "accept",
  "accept-language",
  "origin",
  "cookie",
]);

export const EDGE_TOKEN_TTL_MS = 15 * 60_000;
export const MIN_VALID_MEDIA_BYTES = 1024;
const MAX_HLS_SEGMENTS = 1800;

export type EdgeTokenPayload =
  | {
      type: "direct-proxy";
      url: string;
      headers: Record<string, string>;
      filename: string;
      ext: AllowedExt;
      sizeBytes?: number;
      contentType: string;
      expiresAt: number;
    }
  | {
      type: "hls-proxy";
      url: string;
      headers: Record<string, string>;
      filename: string;
      ext: "ts" | "mp4";
      sizeBytes?: number;
      contentType: string;
      expiresAt: number;
    };

export type UrlValidator = (raw: string) => Promise<URL>;

// ── Web-Standard SSRF Guard ──────────────────────────────────────────────────

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function isPrivateIpLiteral(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (IPV4_LITERAL_RE.test(ip)) return isPrivateIpv4(ip);
  if (ip.includes(":")) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice(7);
      if (IPV4_LITERAL_RE.test(mapped)) return isPrivateIpv4(mapped);
    }
    if (
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb") ||
      ip.startsWith("ff")
    ) {
      return true;
    }
    return false;
  }
  return false;
}

export function assertPublicUrlSyntax(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) {
    throw new Error("Enter a valid video URL.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("That does not look like a valid URL. Include https:// at the start.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// video links are supported.");
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "[::1]" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost")
  ) {
    throw new Error("Local and private network addresses are not allowed.");
  }

  const unbracketed = host.replace(/^\[|\]$/g, "");
  if (IPV4_LITERAL_RE.test(unbracketed) || unbracketed.includes(":")) {
    if (isPrivateIpLiteral(unbracketed)) {
      throw new Error("Local and private network addresses are not allowed.");
    }
  }

  return parsed;
}

export async function safeEdgeFetch(
  initialUrl: URL,
  init: Omit<RequestInit, "redirect">,
  validateUrl: UrlValidator = async (u) => assertPublicUrlSyntax(u),
  maxRedirects = 6,
): Promise<Response> {
  let current = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(current.toString(), { ...init, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return res;
      if (hop === maxRedirects) {
        throw new Error("Too many redirects while fetching media.");
      }
      await res.body?.cancel().catch(() => {});
      const nextRaw = new URL(loc, current).toString();
      current = await validateUrl(nextRaw);
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects while fetching media.");
}

// ── Shared Formatting & Sanitization Helpers ─────────────────────────────────

export function sanitizeHttpThumbnail(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
  } catch {
    return undefined;
  }
  return undefined;
}

export function normalizeAllowedExt(raw: string | undefined, fallback: AllowedExt): AllowedExt {
  const clean = (raw ?? "").trim().toLowerCase().replace(/^\./, "");
  if (ALLOWED_EXTS.has(clean as AllowedExt)) {
    return clean as AllowedExt;
  }
  return fallback;
}

export function safeDownloadFilename(title: string | undefined, ext: AllowedExt): string {
  const cleaned = (title ?? "video")
    .replace(/[\r\n\t\0]/g, " ")
    .replace(/[<>:"/\\|?*]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 110);
  const base = cleaned || "video";
  return `${base}.${ext}`;
}

export function contentTypeForExt(ext: AllowedExt): string {
  switch (ext) {
    case "mp4":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "mkv":
      return "video/x-matroska";
    case "mp3":
      return "audio/mpeg";
    case "m4a":
      return "audio/mp4";
    case "opus":
      return "audio/ogg";
    case "ts":
      return "video/mp2t";
  }
}

export function isRejectedMediaContentType(rawContentType: string | null | undefined): boolean {
  const ct = (rawContentType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (!ct) return false;
  return (
    ct.startsWith("text/") ||
    ct.includes("html") ||
    ct.includes("json") ||
    ct.includes("xml") ||
    ct.includes("mpegurl") ||
    ct.includes("dash+xml") ||
    ct.includes("javascript")
  );
}

export function sanitizeUpstreamHeaders(
  raw: Record<string, string> | undefined,
): Record<string, string> {
  const clean: Record<string, string> = {};
  if (raw && typeof raw === "object") {
    let totalBytes = 0;
    for (const [k, v] of Object.entries(raw)) {
      const key = k.trim().toLowerCase();
      if (!ALLOWED_UPSTREAM_HEADERS.has(key)) continue;
      if (typeof v !== "string") continue;
      const val = v.replace(/[\r\n\0]+/g, " ").trim();
      if (!val || val.length > 8192) continue;
      totalBytes += key.length + val.length;
      if (totalBytes > 24_576) break;
      clean[key] = val;
    }
  }
  if (!clean["user-agent"]) {
    clean["user-agent"] = DEFAULT_BROWSER_UA;
  }
  return clean;
}

export function normalizeCookieHeader(rawCookies: string | undefined): string | undefined {
  const raw = (rawCookies ?? "").replace(/^\uFEFF/, "").trim();
  if (!raw) return undefined;
  const lines = raw.split(/\r?\n/);
  const looksNetscape =
    /^#\s*(Netscape|HTTP Cookie File)/i.test(lines[0] ?? "") ||
    lines.some((l) => {
      const t = l.trim();
      return t && !t.startsWith("#") && t.split("\t").length >= 7;
    });
  if (!looksNetscape) {
    const cleaned = raw
      .replace(/^cookie:\s*/i, "")
      .replace(/[\r\n]+/g, "; ")
      .trim();
    return cleaned || undefined;
  }
  const pairs: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const cols = t.split("\t");
    if (cols.length >= 7) {
      const name = (cols[5] ?? "").trim();
      const value = (cols[6] ?? "").trim();
      if (name && value) pairs.push(`${name}=${value}`);
    }
  }
  return pairs.length > 0 ? pairs.join("; ") : undefined;
}

function resolutionBadge(height: number): string {
  if (height >= 2160) return `${height}p · 4K`;
  if (height >= 1440) return `${height}p · 2K`;
  if (height >= 1080) return `${height}p · Full HD`;
  if (height >= 720) return `${height}p · HD`;
  if (height >= 480) return `${height}p · SD`;
  return `${height}p`;
}

// ── Stateless HMAC-SHA256 Signed Edge Tokens (Zero FS / Multi-Isolate Safe) ──

let hmacKeyPromise: Promise<CryptoKey> | null = null;
const memoryFallbackTokens = new Map<string, EdgeTokenPayload>();

function getTokenSecretMaterial(): string {
  const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
  const env = g.process?.env;
  const fromEnv =
    env?.["DOWNLOAD_TOKEN_SECRET"]?.trim() ||
    env?.["TURSO_AUTH_TOKEN"]?.trim() ||
    env?.["TURSO_DATABASE_URL"]?.trim();
  if (fromEnv) return fromEnv;
  // Deterministic fallback scoped to this deployment so tokens stay valid
  // across Cloudflare Worker isolates even when no custom env secret is set.
  return "streamcheck-edge-dl-token-v1-a8f4c291e0b73d5642";
}

function getHmacKey(): Promise<CryptoKey> {
  if (!hmacKeyPromise) {
    const bytes = new TextEncoder().encode(getTokenSecretMaterial());
    hmacKeyPromise = crypto.subtle.importKey(
      "raw",
      bytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  }
  return hmacKeyPromise;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Uint8Array<ArrayBuffer> | null {
  try {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
    const binary = atob(padded);
    const buf = new ArrayBuffer(binary.length);
    const out = new Uint8Array(buf);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export async function signEdgeToken(payload: EdgeTokenPayload): Promise<string> {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  const encoded = toBase64Url(jsonBytes);
  const key = await getHmacKey();
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded));
  const sig = toBase64Url(new Uint8Array(sigBuf));
  const token = `e1.${encoded}.${sig}`;
  // Also keep in memory for fast local lookups when small
  if (memoryFallbackTokens.size > 500) memoryFallbackTokens.clear();
  memoryFallbackTokens.set(token, payload);
  return token;
}

export async function verifyEdgeToken(token: string): Promise<EdgeTokenPayload | null> {
  if (!token.startsWith("e1.")) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const encoded = parts[1];
  const sigStr = parts[2];
  if (!encoded || !sigStr || encoded.length > 32_768) return null;

  const sigBytes = fromBase64Url(sigStr);
  if (!sigBytes) return null;

  try {
    const key = await getHmacKey();
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      new TextEncoder().encode(encoded),
    );
    if (!valid) return null;

    const jsonBytes = fromBase64Url(encoded);
    if (!jsonBytes) return null;
    const parsed = JSON.parse(new TextDecoder().decode(jsonBytes)) as EdgeTokenPayload;
    if (
      !parsed ||
      (parsed.type !== "direct-proxy" && parsed.type !== "hls-proxy") ||
      typeof parsed.url !== "string" ||
      typeof parsed.expiresAt !== "number" ||
      parsed.expiresAt < Date.now()
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

// ── HLS (.m3u8) Pure-JS Parser & Concurrent Streaming Remuxer ────────────────

export type HlsVariant = {
  url: string;
  height: number;
  width?: number;
  bandwidth?: number;
  fps?: number;
  codecs?: string;
};

function parseM3u8Attributes(attrStr: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,\s]*))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    const k = (m[1] ?? "").toUpperCase();
    const v = m[3] !== undefined ? m[3] : (m[4] ?? "");
    if (k) out[k] = v;
  }
  return out;
}

export async function parseHlsMasterVariants(
  masterUrl: URL,
  headers: Record<string, string>,
  validateUrl: UrlValidator,
): Promise<{ variants: HlsVariant[]; isMediaPlaylist: boolean; durationSec?: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await safeEdgeFetch(masterUrl, { headers, signal: controller.signal }, validateUrl);
    if (!res.ok) return { variants: [], isMediaPlaylist: false };
    const text = await res.text();
    if (!text.includes("#EXTM3U")) return { variants: [], isMediaPlaylist: false };

    const lines = text.split(/\r?\n/).map((l) => l.trim());
    const variants: HlsVariant[] = [];
    let isMediaPlaylist = false;
    let totalDuration = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.startsWith("#EXTINF:")) {
        isMediaPlaylist = true;
        const dur = parseFloat(line.slice(8).split(",")[0] ?? "0");
        if (Number.isFinite(dur) && dur > 0) totalDuration += dur;
        continue;
      }
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const attrs = parseM3u8Attributes(line.slice(18));
        // Find next non-comment URI line
        let nextUri = "";
        for (let j = i + 1; j < lines.length; j++) {
          const candidate = lines[j] ?? "";
          if (!candidate || candidate.startsWith("#")) continue;
          nextUri = candidate;
          i = j;
          break;
        }
        if (!nextUri) continue;
        let absUrl: string;
        try {
          absUrl = new URL(nextUri, masterUrl).toString();
        } catch {
          continue;
        }
        let width: number | undefined;
        let height = 0;
        if (attrs["RESOLUTION"]) {
          const resParts = attrs["RESOLUTION"].split("x");
          const w = Number(resParts[0]);
          const h = Number(resParts[1]);
          if (Number.isFinite(h) && h > 0) height = Math.round(h);
          if (Number.isFinite(w) && w > 0) width = Math.round(w);
        }
        const bw = Number(attrs["BANDWIDTH"] ?? attrs["AVERAGE-BANDWIDTH"] ?? "0");
        const fps = Number(attrs["FRAME-RATE"] ?? "0");
        variants.push({
          url: absUrl,
          height,
          ...(width ? { width } : {}),
          ...(Number.isFinite(bw) && bw > 0 ? { bandwidth: Math.round(bw) } : {}),
          ...(Number.isFinite(fps) && fps > 0 ? { fps: Math.round(fps) } : {}),
          ...(attrs["CODECS"] ? { codecs: attrs["CODECS"] } : {}),
        });
      }
    }

    return {
      variants,
      isMediaPlaylist,
      ...(totalDuration > 0 ? { durationSec: Math.round(totalDuration) } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pure-JS HLS streaming assembler (works on Cloudflare Workers with zero ffmpeg!).
 * Resolves variant playlist segments, fetches them in concurrent batches of 6,
 * and streams concatenated MPEG-TS bytes directly to the HTTP response.
 */
export async function createEdgeHlsStream(
  playlistUrlStr: string,
  headers: Record<string, string>,
  validateUrl: UrlValidator,
  signal?: AbortSignal,
): Promise<{ stream: ReadableStream<Uint8Array>; isFmp4: boolean }> {
  let targetUrl = await validateUrl(playlistUrlStr);
  const res = await safeEdgeFetch(
    targetUrl,
    { headers, ...(signal ? { signal } : {}) },
    validateUrl,
  );
  if (!res.ok) {
    throw new Error(`Could not fetch HLS playlist (HTTP ${res.status}).`);
  }
  let text = await res.text();
  if (!text.includes("#EXTM3U")) {
    throw new Error("The stream did not return a valid HLS playlist.");
  }

  // If this is a master playlist, pick the highest-bandwidth variant automatically.
  if (text.includes("#EXT-X-STREAM-INF:")) {
    const parsed = await parseHlsMasterVariants(targetUrl, headers, validateUrl);
    const best = [...parsed.variants].sort(
      (a, b) => b.height - a.height || (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
    )[0];
    if (!best) throw new Error("HLS playlist contained no playable video variants.");
    targetUrl = await validateUrl(best.url);
    const vRes = await safeEdgeFetch(
      targetUrl,
      { headers, ...(signal ? { signal } : {}) },
      validateUrl,
    );
    if (!vRes.ok) throw new Error(`Could not fetch HLS variant (HTTP ${vRes.status}).`);
    text = await vRes.text();
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let initSegmentUrl: string | undefined;
  const segmentUrls: string[] = [];

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#EXT-X-KEY:") && !line.includes("METHOD=NONE")) {
      throw new Error("This HLS stream is DRM/AES encrypted and requires server-side FFmpeg.");
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseM3u8Attributes(line.slice(11));
      if (attrs["URI"]) {
        try {
          initSegmentUrl = new URL(attrs["URI"], targetUrl).toString();
        } catch {
          // ignore malformed map URI
        }
      }
      continue;
    }
    if (line.startsWith("#")) continue;
    try {
      segmentUrls.push(new URL(line, targetUrl).toString());
    } catch {
      // skip invalid URI
    }
    if (segmentUrls.length >= MAX_HLS_SEGMENTS) break;
  }

  if (segmentUrls.length === 0) {
    throw new Error("HLS playlist contained no downloadable media segments.");
  }

  const allUrls = initSegmentUrl ? [initSegmentUrl, ...segmentUrls] : segmentUrls;
  const isFmp4 = Boolean(initSegmentUrl) || /\.m4s(\?|$)/i.test(segmentUrls[0] ?? "");

  const BATCH_SIZE = 6;
  let aborted = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (let i = 0; i < allUrls.length; i += BATCH_SIZE) {
          if (aborted || signal?.aborted) break;
          const batch = allUrls.slice(i, i + BATCH_SIZE);
          const buffers = await Promise.all(
            batch.map(async (segUrlStr) => {
              const segUrl = await validateUrl(segUrlStr);
              const segRes = await safeEdgeFetch(
                segUrl,
                { headers, ...(signal ? { signal } : {}) },
                validateUrl,
              );
              if (!segRes.ok) {
                throw new Error(`Segment fetch failed (HTTP ${segRes.status}).`);
              }
              return new Uint8Array(await segRes.arrayBuffer());
            }),
          );
          for (const buf of buffers) {
            if (aborted || signal?.aborted) break;
            if (buf.byteLength > 0) controller.enqueue(buf);
          }
        }
        if (!aborted) controller.close();
      } catch (err) {
        if (!aborted) controller.error(err);
      }
    },
    cancel() {
      aborted = true;
    },
  });

  return { stream, isFmp4 };
}

// ── Site-Specific Pure-JS Extractors ─────────────────────────────────────────

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .trim();
}

function unescapeJsonUrl(raw: string): string {
  return raw
    .replace(/\\u002F/gi, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\\//g, "/")
    .trim();
}

function extractMetaTag(html: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) return decodeHtmlEntities(m[1]);
  }
  return undefined;
}

function extractHtmlTitle(html: string): string | undefined {
  const og = extractMetaTag(html, "og:title") ?? extractMetaTag(html, "twitter:title");
  if (og) return og;
  const m = /<title[^>]*>([^<]+)<\/title>/i.exec(html);
  return m?.[1] ? decodeHtmlEntities(m[1]) : undefined;
}

function isYouTubeHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "youtu.be" ||
    h === "youtube.com" ||
    h.endsWith(".youtube.com") ||
    h === "youtube-nocookie.com" ||
    h.endsWith(".youtube-nocookie.com")
  );
}

function extractYouTubeVideoId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (host === "youtu.be") {
    const id = url.pathname.replace(/^\/+/, "").split("/")[0];
    return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
  }
  const v = url.searchParams.get("v");
  if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
  const m = /^\/(?:shorts|embed|live|v)\/([a-zA-Z0-9_-]{11})/.exec(url.pathname);
  return m?.[1] ?? null;
}

async function buildHlsFormatOptions(params: {
  masterUrl: URL;
  headers: Record<string, string>;
  title: string;
  durationSec?: number;
  validateUrl: UrlValidator;
  preferTsOnEdge: boolean;
}): Promise<{ formats: VideoFormatOption[]; durationSec?: number }> {
  const parsed = await parseHlsMasterVariants(params.masterUrl, params.headers, params.validateUrl);
  const durationSec = params.durationSec ?? parsed.durationSec;
  const outExt: "ts" | "mp4" = params.preferTsOnEdge ? "ts" : "mp4";
  const formats: VideoFormatOption[] = [];

  if (parsed.variants.length > 0) {
    const byHeight = new Map<number, HlsVariant>();
    for (const v of parsed.variants) {
      const key = v.height || 0;
      const existing = byHeight.get(key);
      if (!existing || (v.bandwidth ?? 0) > (existing.bandwidth ?? 0)) {
        byHeight.set(key, v);
      }
    }
    const sorted = [...byHeight.values()].sort(
      (a, b) => b.height - a.height || (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
    );

    for (const v of sorted) {
      const estBytes =
        v.bandwidth && durationSec ? Math.round((v.bandwidth / 8) * durationSec) : undefined;
      const hlsToken = await signEdgeToken({
        type: "hls-proxy",
        url: v.url,
        headers: sanitizeUpstreamHeaders(params.headers),
        filename: safeDownloadFilename(params.title, params.preferTsOnEdge ? "ts" : "mp4"),
        ext: params.preferTsOnEdge ? "ts" : "mp4",
        ...(estBytes ? { sizeBytes: estBytes } : {}),
        contentType: params.preferTsOnEdge ? "video/mp2t" : "video/mp4",
        expiresAt: Date.now() + EDGE_TOKEN_TTL_MS,
      });

      const heightLabel = v.height > 0 ? resolutionBadge(v.height) : "Best available quality";
      const kbps = v.bandwidth ? Math.round(v.bandwidth / 1000) : undefined;

      formats.push({
        key: `hls-${v.height}-${v.bandwidth ?? 0}`,
        formatId: "best",
        kind: "video",
        qualityLabel: heightLabel,
        detail: [
          params.preferTsOnEdge ? "MPEG-TS · HLS stream" : "MP4 · Fast HLS remux",
          kbps ? `${kbps} kbps` : "",
          v.fps && v.fps >= 48 ? `${v.fps}fps` : "",
        ]
          .filter(Boolean)
          .join(" · "),
        height: v.height,
        ...(v.width ? { width: v.width } : {}),
        ...(v.fps ? { fps: v.fps } : {}),
        ext: outExt,
        ...(estBytes ? { sizeBytes: estBytes } : {}),
        ...(kbps ? { bitrateKbps: kbps } : {}),
        needsMerge: !params.preferTsOnEdge,
        directToken: hlsToken,
      });
    }
  } else if (parsed.isMediaPlaylist) {
    const hlsToken = await signEdgeToken({
      type: "hls-proxy",
      url: params.masterUrl.toString(),
      headers: sanitizeUpstreamHeaders(params.headers),
      filename: safeDownloadFilename(params.title, params.preferTsOnEdge ? "ts" : "mp4"),
      ext: params.preferTsOnEdge ? "ts" : "mp4",
      contentType: params.preferTsOnEdge ? "video/mp2t" : "video/mp4",
      expiresAt: Date.now() + EDGE_TOKEN_TTL_MS,
    });
    formats.push({
      key: "hls-media",
      formatId: "best",
      kind: "video",
      qualityLabel: "Original Quality",
      detail: params.preferTsOnEdge ? "MPEG-TS · HLS stream" : "MP4 · Fast HLS remux",
      height: 0,
      ext: outExt,
      needsMerge: !params.preferTsOnEdge,
      recommended: true,
      directToken: hlsToken,
    });
  }

  return { formats, ...(durationSec ? { durationSec } : {}) };
}

async function makeDirectOption(params: {
  key: string;
  url: string;
  headers: Record<string, string>;
  title: string;
  height: number;
  width?: number;
  ext: "mp4" | "webm" | "mkv" | "mp3" | "m4a" | "opus";
  kind: "video" | "audio";
  sizeBytes?: number;
  bitrateKbps?: number;
  detailExtra?: string;
  validateUrl: UrlValidator;
}): Promise<VideoFormatOption | null> {
  try {
    const validated = await params.validateUrl(params.url);
    const filename = safeDownloadFilename(params.title, params.ext);
    const directToken = await signEdgeToken({
      type: "direct-proxy",
      url: validated.toString(),
      headers: sanitizeUpstreamHeaders(params.headers),
      filename,
      ext: params.ext,
      ...(params.sizeBytes ? { sizeBytes: params.sizeBytes } : {}),
      contentType: contentTypeForExt(params.ext),
      expiresAt: Date.now() + EDGE_TOKEN_TTL_MS,
    });

    const qualityLabel =
      params.kind === "audio"
        ? `Audio · ${params.ext.toUpperCase()}`
        : params.height > 0
          ? resolutionBadge(params.height)
          : "Original Quality";

    return {
      key: params.key,
      formatId: "direct",
      kind: params.kind,
      qualityLabel,
      detail: [params.ext.toUpperCase(), params.detailExtra ?? "", "Instant stream"]
        .filter(Boolean)
        .join(" · "),
      height: params.height,
      ...(params.width ? { width: params.width } : {}),
      ext: params.ext,
      ...(params.sizeBytes ? { sizeBytes: params.sizeBytes } : {}),
      ...(params.bitrateKbps ? { bitrateKbps: params.bitrateKbps } : {}),
      needsMerge: false,
      directToken,
    };
  } catch {
    return null;
  }
}

function finalizeRecommended(formats: VideoFormatOption[]): VideoFormatOption[] {
  const videos = formats.filter((f) => f.kind === "video");
  if (videos.length > 0 && !videos.some((v) => v.recommended)) {
    const preferred =
      videos.find((v) => v.height === 1080) ?? videos.find((v) => v.height === 720) ?? videos[0];
    if (preferred) preferred.recommended = true;
  }
  return formats;
}

// ── 1. Direct Media & Direct HLS URLs ────────────────────────────────────────

async function extractDirectOrHlsUrl(
  url: URL,
  headers: Record<string, string>,
  validateUrl: UrlValidator,
  preferTsOnEdge: boolean,
): Promise<VideoInspectResult | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    let res = await safeEdgeFetch(
      url,
      { method: "HEAD", headers, signal: controller.signal },
      validateUrl,
    );
    if (res.status === 405 || res.status === 403 || res.status === 501 || res.status === 400) {
      await res.body?.cancel().catch(() => {});
      res = await safeEdgeFetch(
        url,
        {
          method: "GET",
          headers: { ...headers, range: "bytes=0-1023" },
          signal: controller.signal,
        },
        validateUrl,
      );
    }
    await res.body?.cancel().catch(() => {});
    if (!res.ok && res.status !== 206) return null;
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();

    const isHls = ct.includes("mpegurl") || /\.m3u8(\?|$)/i.test(url.pathname);
    const isDirectVideo =
      !isHls && (ct.startsWith("video/") || /\.(mp4|webm|mkv|mov)(\?|$)/i.test(url.pathname));
    const isDirectAudio =
      !isHls && (ct.startsWith("audio/") || /\.(mp3|m4a|opus|ogg)(\?|$)/i.test(url.pathname));

    if (!isHls && !isDirectVideo && !isDirectAudio) return null;

    const rawName = decodeURIComponent(url.pathname.split("/").pop() || "video").replace(
      /\.[a-z0-9]{2,5}$/i,
      "",
    );
    const title = rawName || url.hostname;

    if (isHls) {
      const { formats, durationSec } = await buildHlsFormatOptions({
        masterUrl: url,
        headers,
        title,
        validateUrl,
        preferTsOnEdge,
      });
      if (formats.length === 0) return null;
      return {
        url: url.toString(),
        webpageUrl: url.toString(),
        title,
        site: url.hostname,
        ...(durationSec ? { durationSec } : {}),
        formats: finalizeRecommended(formats),
      };
    }

    const crMatch = /\/\s*(\d+)$/.exec((res.headers.get("content-range") ?? "").trim());
    const crTotal = crMatch?.[1] ? Number(crMatch[1]) : 0;
    const cl = res.status === 200 ? Number(res.headers.get("content-length") ?? "0") : 0;
    const rawSize = crTotal > 0 ? crTotal : cl;
    const sizeBytes =
      Number.isFinite(rawSize) && rawSize >= MIN_VALID_MEDIA_BYTES ? rawSize : undefined;
    const ext = isDirectAudio
      ? ct.includes("mpeg") || /\.mp3$/i.test(url.pathname)
        ? "mp3"
        : "m4a"
      : ct.includes("webm") || /\.webm$/i.test(url.pathname)
        ? "webm"
        : "mp4";

    const opt = await makeDirectOption({
      key: "direct-source",
      url: url.toString(),
      headers,
      title,
      height: 0,
      ext,
      kind: isDirectAudio ? "audio" : "video",
      ...(sizeBytes ? { sizeBytes } : {}),
      validateUrl,
    });
    if (!opt) return null;
    opt.recommended = true;

    return {
      url: url.toString(),
      webpageUrl: url.toString(),
      title,
      site: url.hostname,
      formats: [opt],
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── 2. YouTube Pure-JS Extractor (Innertube + oEmbed) ────────────────────────

export async function fetchYouTubeOembedFallback(
  url: URL,
  hadCookies: boolean,
): Promise<VideoInspectResult | null> {
  if (!isYouTubeHost(url.hostname)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url.toString())}&format=json`;
    const res = await fetch(oembedUrl, {
      signal: controller.signal,
      headers: { "user-agent": DEFAULT_BROWSER_UA, accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    };
    const title = (data.title ?? "").trim() || "YouTube video";
    const uploader = (data.author_name ?? "").trim() || undefined;
    const thumbnail = sanitizeHttpThumbnail(data.thumbnail_url);

    return {
      url: url.toString(),
      webpageUrl: url.toString(),
      title,
      ...(uploader ? { uploader } : {}),
      site: "YouTube",
      ...(thumbnail ? { thumbnail } : {}),
      formats: [],
      requiresAuth: true,
      authNotice: hadCookies
        ? "YouTube rejected the provided cookies or they have expired. Export fresh YouTube cookies from your browser and retry."
        : "YouTube requires browser verification for requests coming from cloud server IPs. Load your YouTube cookies.txt (or paste your browser Cookie header) below to unlock all resolutions and downloads.",
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function extractYouTubeEdge(
  url: URL,
  cookieHeader: string | undefined,
  validateUrl: UrlValidator,
): Promise<VideoInspectResult | null> {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) return null;

  const clients = [
    {
      clientName: "IOS",
      clientVersion: "19.29.1",
      deviceMake: "Apple",
      deviceModel: "iPhone16,2",
      osName: "iPhone",
      osVersion: "17.5.1.21F90",
      ua: "com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)",
    },
    {
      clientName: "ANDROID",
      clientVersion: "19.29.37",
      androidSdkVersion: 34,
      ua: "com.google.android.youtube/19.29.37 (Linux; U; Android 14) gzip",
    },
    {
      clientName: "WEB",
      clientVersion: "2.20241114.01.00",
      ua: DEFAULT_BROWSER_UA,
    },
  ];

  for (const client of clients) {
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": client.ua,
        origin: "https://www.youtube.com",
        referer: `https://www.youtube.com/watch?v=${videoId}`,
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      };

      const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers,
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              hl: "en",
              gl: "US",
              clientName: client.clientName,
              clientVersion: client.clientVersion,
              ...(client.androidSdkVersion ? { androidSdkVersion: client.androidSdkVersion } : {}),
              ...(client.deviceMake ? { deviceMake: client.deviceMake } : {}),
              ...(client.deviceModel ? { deviceModel: client.deviceModel } : {}),
              ...(client.osName ? { osName: client.osName } : {}),
              ...(client.osVersion ? { osVersion: client.osVersion } : {}),
            },
          },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      });
      if (!res.ok) continue;

      const data = (await res.json()) as {
        playabilityStatus?: { status?: string; reason?: string };
        videoDetails?: {
          title?: string;
          author?: string;
          lengthSeconds?: string;
          thumbnail?: { thumbnails?: Array<{ url?: string }> };
        };
        streamingData?: {
          formats?: Array<{
            url?: string;
            mimeType?: string;
            height?: number;
            width?: number;
            bitrate?: number;
            contentLength?: string;
            fps?: number;
          }>;
          adaptiveFormats?: Array<{
            url?: string;
            mimeType?: string;
            height?: number;
            width?: number;
            bitrate?: number;
            contentLength?: string;
            audioQuality?: string;
          }>;
        };
      };

      if (data.playabilityStatus?.status !== "OK" || !data.streamingData) continue;

      const title = (data.videoDetails?.title ?? "YouTube video").trim();
      const uploader = (data.videoDetails?.author ?? "").trim() || undefined;
      const durationSec = Number(data.videoDetails?.lengthSeconds ?? "0") || undefined;
      const thumbs = data.videoDetails?.thumbnail?.thumbnails ?? [];
      const thumbnail = sanitizeHttpThumbnail(thumbs[thumbs.length - 1]?.url);

      const formats: VideoFormatOption[] = [];
      const streamHeaders = sanitizeUpstreamHeaders({
        "user-agent": client.ua,
        referer: "https://www.youtube.com/",
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      });

      const byHeight = new Map<number, VideoFormatOption>();
      for (const f of data.streamingData.formats ?? []) {
        if (!f.url || !f.height) continue;
        const isWebm = (f.mimeType ?? "").includes("webm");
        const ext = isWebm ? "webm" : "mp4";
        const sizeBytes = Number(f.contentLength ?? "0") || undefined;
        const opt = await makeDirectOption({
          key: `yt-prog-${f.height}-${ext}`,
          url: f.url,
          headers: streamHeaders,
          title,
          height: f.height,
          ...(f.width ? { width: f.width } : {}),
          ext,
          kind: "video",
          ...(sizeBytes ? { sizeBytes } : {}),
          ...(f.bitrate ? { bitrateKbps: Math.round(f.bitrate / 1000) } : {}),
          validateUrl,
        });
        if (opt && (!byHeight.has(f.height) || ext === "mp4")) {
          byHeight.set(f.height, opt);
        }
      }

      for (const opt of [...byHeight.values()].sort((a, b) => b.height - a.height)) {
        formats.push(opt);
      }

      // Also expose best M4A audio track from adaptiveFormats
      const bestM4a = (data.streamingData.adaptiveFormats ?? [])
        .filter((f) => f.url && (f.mimeType ?? "").startsWith("audio/mp4"))
        .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];
      if (bestM4a?.url) {
        const sizeBytes = Number(bestM4a.contentLength ?? "0") || undefined;
        const audioOpt = await makeDirectOption({
          key: "yt-audio-m4a",
          url: bestM4a.url,
          headers: streamHeaders,
          title,
          height: 0,
          ext: "m4a",
          kind: "audio",
          ...(sizeBytes ? { sizeBytes } : {}),
          ...(bestM4a.bitrate ? { bitrateKbps: Math.round(bestM4a.bitrate / 1000) } : {}),
          detailExtra: "AAC",
          validateUrl,
        });
        if (audioOpt) formats.push(audioOpt);
      }

      if (formats.length > 0) {
        return {
          url: url.toString(),
          webpageUrl: `https://www.youtube.com/watch?v=${videoId}`,
          title,
          ...(uploader ? { uploader } : {}),
          site: "YouTube",
          ...(durationSec ? { durationSec } : {}),
          ...(thumbnail ? { thumbnail } : {}),
          formats: finalizeRecommended(formats),
        };
      }
    } catch {
      // try next client
    }
  }

  return fetchYouTubeOembedFallback(url, Boolean(cookieHeader));
}

// ── 3. Pornhub Pure-JS Extractor ─────────────────────────────────────────────

async function extractPornhubEdge(
  url: URL,
  html: string,
  headers: Record<string, string>,
  validateUrl: UrlValidator,
  preferTsOnEdge: boolean,
): Promise<VideoInspectResult | null> {
  const fvMatch = /var\s+flashvars_\d+\s*=\s*(\{[\s\S]*?\});\s*\n/.exec(html);
  if (!fvMatch?.[1]) return null;

  let fv: {
    video_title?: string;
    image_url?: string;
    video_duration?: number | string;
    mediaDefinitions?: Array<{
      format?: string;
      quality?: string | number | Array<string | number>;
      videoUrl?: string;
    }>;
  };
  try {
    fv = JSON.parse(fvMatch[1]) as typeof fv;
  } catch {
    return null;
  }

  const title = (fv.video_title ?? extractHtmlTitle(html) ?? "Pornhub video").trim();
  const thumbnail = sanitizeHttpThumbnail(fv.image_url ?? extractMetaTag(html, "og:image"));
  const durationSec = Number(fv.video_duration ?? "0") || undefined;

  const streamHeaders = sanitizeUpstreamHeaders({
    ...headers,
    referer: url.toString(),
  });

  const formats: VideoFormatOption[] = [];
  const byHeight = new Map<number, VideoFormatOption>();
  let hlsUrlCandidate: string | undefined;

  for (const def of fv.mediaDefinitions ?? []) {
    const rawUrl = (def.videoUrl ?? "").trim();
    if (!rawUrl) continue;

    if (def.format === "mp4") {
      // Pornhub often points mp4 mediaDefinition at a JSON get_media endpoint listing all MP4 qualities.
      if (rawUrl.includes("get_media") || !/\.mp4(\?|$)/i.test(rawUrl)) {
        try {
          const mediaUrl = await validateUrl(rawUrl);
          const mRes = await safeEdgeFetch(mediaUrl, { headers: streamHeaders }, validateUrl);
          if (mRes.ok) {
            const list = (await mRes.json()) as Array<{
              quality?: string | number;
              videoUrl?: string;
            }>;
            if (Array.isArray(list)) {
              for (const item of list) {
                if (!item.videoUrl) continue;
                const h = Number(String(item.quality ?? "0").replace(/[^\d]/g, "")) || 0;
                const opt = await makeDirectOption({
                  key: `ph-mp4-${h}`,
                  url: item.videoUrl,
                  headers: streamHeaders,
                  title,
                  height: h,
                  ext: "mp4",
                  kind: "video",
                  validateUrl,
                });
                if (opt && !byHeight.has(h)) byHeight.set(h, opt);
              }
            }
          }
        } catch {
          // fall through to HLS
        }
      } else {
        const h = Number(String(def.quality ?? "0").replace(/[^\d]/g, "")) || 0;
        const opt = await makeDirectOption({
          key: `ph-mp4-${h}`,
          url: rawUrl,
          headers: streamHeaders,
          title,
          height: h,
          ext: "mp4",
          kind: "video",
          validateUrl,
        });
        if (opt && !byHeight.has(h)) byHeight.set(h, opt);
      }
    } else if (def.format === "hls" && !hlsUrlCandidate) {
      hlsUrlCandidate = rawUrl;
    }
  }

  for (const opt of [...byHeight.values()].sort((a, b) => b.height - a.height)) {
    formats.push(opt);
  }

  if (formats.length === 0 && hlsUrlCandidate) {
    try {
      const validatedHls = await validateUrl(hlsUrlCandidate);
      const hls = await buildHlsFormatOptions({
        masterUrl: validatedHls,
        headers: streamHeaders,
        title,
        ...(durationSec ? { durationSec } : {}),
        validateUrl,
        preferTsOnEdge,
      });
      formats.push(...hls.formats);
    } catch {
      // ignore
    }
  }

  if (formats.length === 0) return null;

  return {
    url: url.toString(),
    webpageUrl: url.toString(),
    title,
    site: "PornHub",
    ...(durationSec ? { durationSec } : {}),
    ...(thumbnail ? { thumbnail } : {}),
    formats: finalizeRecommended(formats),
  };
}

// ── 4. XVideos / XNXX Pure-JS Extractor ──────────────────────────────────────

async function extractXVideosXnxxEdge(
  url: URL,
  html: string,
  headers: Record<string, string>,
  validateUrl: UrlValidator,
  preferTsOnEdge: boolean,
): Promise<VideoInspectResult | null> {
  const highMp4 = /html5player\.setVideoUrlHigh\(\s*['"]([^'"]+)['"]\s*\)/.exec(html)?.[1];
  const lowMp4 = /html5player\.setVideoUrlLow\(\s*['"]([^'"]+)['"]\s*\)/.exec(html)?.[1];
  const hlsUrl = /html5player\.setVideoHLS\(\s*['"]([^'"]+)['"]\s*\)/.exec(html)?.[1];

  if (!highMp4 && !lowMp4 && !hlsUrl) return null;

  const rawTitle =
    /html5player\.setVideoTitle\(\s*['"]([^'"]+)['"]\s*\)/.exec(html)?.[1] ??
    extractHtmlTitle(html) ??
    "Video";
  const title = decodeHtmlEntities(rawTitle.replace(/\\'/g, "'"));
  const thumb =
    /html5player\.setThumbUrl169\(\s*['"]([^'"]+)['"]\s*\)/.exec(html)?.[1] ??
    /html5player\.setThumbUrl\(\s*['"]([^'"]+)['"]\s*\)/.exec(html)?.[1] ??
    extractMetaTag(html, "og:image");
  const thumbnail = sanitizeHttpThumbnail(thumb);

  const streamHeaders = sanitizeUpstreamHeaders({
    ...headers,
    referer: url.toString(),
  });

  const formats: VideoFormatOption[] = [];

  // Prefer instant MP4s first
  if (highMp4) {
    const opt = await makeDirectOption({
      key: "xv-high-mp4",
      url: unescapeJsonUrl(highMp4),
      headers: streamHeaders,
      title,
      height: 720,
      ext: "mp4",
      kind: "video",
      detailExtra: "High MP4",
      validateUrl,
    });
    if (opt) {
      opt.qualityLabel = "High Quality · MP4";
      formats.push(opt);
    }
  }

  if (lowMp4) {
    const opt = await makeDirectOption({
      key: "xv-low-mp4",
      url: unescapeJsonUrl(lowMp4),
      headers: streamHeaders,
      title,
      height: 360,
      ext: "mp4",
      kind: "video",
      detailExtra: "Low MP4",
      validateUrl,
    });
    if (opt) {
      opt.qualityLabel = "Low Quality · MP4";
      formats.push(opt);
    }
  }

  // Also add full HLS resolution ladder (1080p, 720p, 480p, 360p, 250p)
  if (hlsUrl) {
    try {
      const validatedHls = await validateUrl(unescapeJsonUrl(hlsUrl));
      const hls = await buildHlsFormatOptions({
        masterUrl: validatedHls,
        headers: streamHeaders,
        title,
        validateUrl,
        preferTsOnEdge,
      });
      formats.push(...hls.formats);
    } catch {
      // keep direct MP4s
    }
  }

  if (formats.length === 0) return null;

  const site = url.hostname.toLowerCase().includes("xnxx") ? "XNXX" : "XVideos";
  return {
    url: url.toString(),
    webpageUrl: url.toString(),
    title,
    site,
    ...(thumbnail ? { thumbnail } : {}),
    formats: finalizeRecommended(formats),
  };
}

// ── 5. Vimeo Pure-JS Extractor ───────────────────────────────────────────────

async function extractVimeoEdge(
  url: URL,
  headers: Record<string, string>,
  validateUrl: UrlValidator,
  preferTsOnEdge: boolean,
): Promise<VideoInspectResult | null> {
  const idMatch = /\/(?:video\/|channels\/[^/]+\/|groups\/[^/]+\/videos\/)?(\d{5,12})/.exec(
    url.pathname,
  );
  if (!idMatch?.[1]) return null;

  try {
    const cfgUrl = await validateUrl(`https://player.vimeo.com/video/${idMatch[1]}/config`);
    const res = await safeEdgeFetch(
      cfgUrl,
      { headers: { ...headers, referer: "https://vimeo.com/" } },
      validateUrl,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      video?: {
        title?: string;
        duration?: number;
        owner?: { name?: string };
        thumbs?: Record<string, string>;
      };
      request?: {
        files?: {
          progressive?: Array<{ url?: string; height?: number; width?: number; fps?: number }>;
          hls?: { cdns?: Record<string, { url?: string }> };
        };
      };
    };

    const title = (data.video?.title ?? `Vimeo ${idMatch[1]}`).trim();
    const uploader = data.video?.owner?.name?.trim() || undefined;
    const durationSec = data.video?.duration ? Math.round(data.video.duration) : undefined;
    const thumbCandidates = Object.values(data.video?.thumbs ?? {});
    const thumbnail = sanitizeHttpThumbnail(thumbCandidates[0]);

    const formats: VideoFormatOption[] = [];
    const prog = [...(data.request?.files?.progressive ?? [])].sort(
      (a, b) => (b.height ?? 0) - (a.height ?? 0),
    );
    for (const p of prog) {
      if (!p.url) continue;
      const opt = await makeDirectOption({
        key: `vimeo-${p.height ?? 0}`,
        url: p.url,
        headers: { "user-agent": DEFAULT_BROWSER_UA, referer: "https://vimeo.com/" },
        title,
        height: p.height ?? 0,
        ...(p.width ? { width: p.width } : {}),
        ext: "mp4",
        kind: "video",
        validateUrl,
      });
      if (opt) formats.push(opt);
    }

    if (formats.length === 0) {
      const hlsEntry = Object.values(data.request?.files?.hls?.cdns ?? {}).find((c) => c.url);
      if (hlsEntry?.url) {
        const validatedHls = await validateUrl(hlsEntry.url);
        const hls = await buildHlsFormatOptions({
          masterUrl: validatedHls,
          headers: { "user-agent": DEFAULT_BROWSER_UA, referer: "https://vimeo.com/" },
          title,
          ...(durationSec ? { durationSec } : {}),
          validateUrl,
          preferTsOnEdge,
        });
        formats.push(...hls.formats);
      }
    }

    if (formats.length === 0) return null;

    return {
      url: url.toString(),
      webpageUrl: url.toString(),
      title,
      ...(uploader ? { uploader } : {}),
      site: "Vimeo",
      ...(durationSec ? { durationSec } : {}),
      ...(thumbnail ? { thumbnail } : {}),
      formats: finalizeRecommended(formats),
    };
  } catch {
    return null;
  }
}

// ── 6. Dailymotion Pure-JS Extractor ─────────────────────────────────────────

async function extractDailymotionEdge(
  url: URL,
  headers: Record<string, string>,
  validateUrl: UrlValidator,
  preferTsOnEdge: boolean,
): Promise<VideoInspectResult | null> {
  const idMatch =
    url.hostname.toLowerCase() === "dai.ly"
      ? /^\/([a-zA-Z0-9]+)/.exec(url.pathname)
      : /\/video\/([a-zA-Z0-9]+)/.exec(url.pathname);
  if (!idMatch?.[1]) return null;

  try {
    const metaUrl = await validateUrl(
      `https://www.dailymotion.com/player/metadata/video/${idMatch[1]}`,
    );
    const res = await safeEdgeFetch(metaUrl, { headers }, validateUrl);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      title?: string;
      duration?: number;
      owner?: { screenname?: string };
      posters?: Record<string, string>;
      qualities?: { auto?: Array<{ url?: string }> };
    };
    const hlsUrl = data.qualities?.auto?.[0]?.url;
    if (!hlsUrl) return null;

    const title = (data.title ?? `Dailymotion ${idMatch[1]}`).trim();
    const uploader = data.owner?.screenname?.trim() || undefined;
    const durationSec = data.duration ? Math.round(data.duration) : undefined;
    const thumbnail = sanitizeHttpThumbnail(
      data.posters?.["720"] ?? data.posters?.["480"] ?? Object.values(data.posters ?? {})[0],
    );

    const validatedHls = await validateUrl(hlsUrl);
    const hls = await buildHlsFormatOptions({
      masterUrl: validatedHls,
      headers,
      title,
      ...(durationSec ? { durationSec } : {}),
      validateUrl,
      preferTsOnEdge,
    });
    if (hls.formats.length === 0) return null;

    return {
      url: url.toString(),
      webpageUrl: url.toString(),
      title,
      ...(uploader ? { uploader } : {}),
      site: "Dailymotion",
      ...(durationSec ? { durationSec } : {}),
      ...(thumbnail ? { thumbnail } : {}),
      formats: finalizeRecommended(hls.formats),
    };
  } catch {
    return null;
  }
}

// ── 7. Reddit Pure-JS Extractor ──────────────────────────────────────────────

async function extractRedditEdge(
  url: URL,
  headers: Record<string, string>,
  validateUrl: UrlValidator,
  preferTsOnEdge: boolean,
): Promise<VideoInspectResult | null> {
  try {
    const jsonUrl = new URL(url.toString());
    jsonUrl.search = "";
    jsonUrl.pathname = jsonUrl.pathname.replace(/\/+$/, "") + ".json";
    const validated = await validateUrl(jsonUrl.toString());
    const res = await safeEdgeFetch(validated, { headers }, validateUrl);
    if (!res.ok) return null;
    const data = (await res.json()) as Array<{
      data?: {
        children?: Array<{
          data?: {
            title?: string;
            author?: string;
            thumbnail?: string;
            secure_media?: {
              reddit_video?: {
                fallback_url?: string;
                hls_url?: string;
                height?: number;
                width?: number;
                duration?: number;
              };
            };
          };
        }>;
      };
    }>;
    const post = data?.[0]?.data?.children?.[0]?.data;
    const rv = post?.secure_media?.reddit_video;
    if (!rv || (!rv.fallback_url && !rv.hls_url)) return null;

    const title = (post?.title ?? "Reddit video").trim();
    const uploader = post?.author ? `u/${post.author}` : undefined;
    const thumbnail = sanitizeHttpThumbnail(post?.thumbnail);
    const durationSec = rv.duration ? Math.round(rv.duration) : undefined;

    const formats: VideoFormatOption[] = [];
    if (rv.hls_url) {
      const validatedHls = await validateUrl(rv.hls_url);
      const hls = await buildHlsFormatOptions({
        masterUrl: validatedHls,
        headers,
        title,
        ...(durationSec ? { durationSec } : {}),
        validateUrl,
        preferTsOnEdge,
      });
      formats.push(...hls.formats);
    }
    if (rv.fallback_url) {
      const opt = await makeDirectOption({
        key: `reddit-mp4-${rv.height ?? 0}`,
        url: rv.fallback_url,
        headers,
        title,
        height: rv.height ?? 0,
        ...(rv.width ? { width: rv.width } : {}),
        ext: "mp4",
        kind: "video",
        validateUrl,
      });
      if (opt) formats.push(opt);
    }

    if (formats.length === 0) return null;
    return {
      url: url.toString(),
      webpageUrl: url.toString(),
      title,
      ...(uploader ? { uploader } : {}),
      site: "Reddit",
      ...(durationSec ? { durationSec } : {}),
      ...(thumbnail ? { thumbnail } : {}),
      formats: finalizeRecommended(formats),
    };
  } catch {
    return null;
  }
}

// ── 8. Generic HTML5 / OpenGraph / Embedded Player Extractor ─────────────────

async function extractGenericHtmlVideoEdge(
  url: URL,
  html: string,
  headers: Record<string, string>,
  validateUrl: UrlValidator,
  preferTsOnEdge: boolean,
): Promise<VideoInspectResult | null> {
  const title = extractHtmlTitle(html) ?? url.hostname;
  const thumbnail = sanitizeHttpThumbnail(
    extractMetaTag(html, "og:image") ?? extractMetaTag(html, "twitter:image"),
  );
  const streamHeaders = sanitizeUpstreamHeaders({ ...headers, referer: url.toString() });

  const mp4Candidates = new Set<string>();
  const hlsCandidates = new Set<string>();

  const addCandidate = (raw: string | undefined) => {
    if (!raw) return;
    const cleaned = unescapeJsonUrl(decodeHtmlEntities(raw));
    if (!cleaned || cleaned.startsWith("data:") || cleaned.startsWith("blob:")) return;
    let abs: string;
    try {
      abs = new URL(cleaned, url).toString();
    } catch {
      return;
    }
    if (/\.m3u8(\?|#|$)/i.test(abs)) {
      hlsCandidates.add(abs);
    } else if (/\.(mp4|webm|mkv|mov)(\?|#|$)/i.test(abs)) {
      mp4Candidates.add(abs);
    }
  };

  // OpenGraph & Twitter player meta tags
  addCandidate(extractMetaTag(html, "og:video:secure_url"));
  addCandidate(extractMetaTag(html, "og:video:url"));
  addCandidate(extractMetaTag(html, "og:video"));
  addCandidate(extractMetaTag(html, "twitter:player:stream"));

  // <video src> and <source src>
  for (const m of html.matchAll(/<(?:video|source)[^>]+src=["']([^"']+)["']/gi)) {
    addCandidate(m[1]);
  }

  // JSON-LD VideoObject contentUrl
  for (const m of html.matchAll(/"contentUrl"\s*:\s*"([^"]+)"/gi)) {
    addCandidate(m[1]);
  }

  // Inline player configs containing mp4/webm/m3u8 URLs
  for (const m of html.matchAll(
    /https?:\\?\/\\?\/[^\s"'<>\\]+?\.(?:mp4|webm|m3u8)(?:\?[^\s"'<>\\]*)?/gi,
  )) {
    addCandidate(m[0]);
    if (mp4Candidates.size + hlsCandidates.size >= 12) break;
  }

  const formats: VideoFormatOption[] = [];
  let idx = 0;

  for (const mp4Url of mp4Candidates) {
    if (idx >= 6) break;
    const ext = /\.webm(\?|#|$)/i.test(mp4Url) ? "webm" : "mp4";
    const resHint = /(2160|1440|1080|720|540|480|360|240)p?\b/i.exec(mp4Url);
    const height = resHint?.[1] ? Number(resHint[1]) : 0;
    const opt = await makeDirectOption({
      key: `gen-mp4-${idx++}`,
      url: mp4Url,
      headers: streamHeaders,
      title,
      height,
      ext,
      kind: "video",
      validateUrl,
    });
    if (opt) formats.push(opt);
  }

  for (const hlsUrl of hlsCandidates) {
    if (formats.length >= 8) break;
    try {
      const validatedHls = await validateUrl(hlsUrl);
      const hls = await buildHlsFormatOptions({
        masterUrl: validatedHls,
        headers: streamHeaders,
        title,
        validateUrl,
        preferTsOnEdge,
      });
      formats.push(...hls.formats);
      if (hls.formats.length > 0) break;
    } catch {
      // try next candidate
    }
  }

  if (formats.length === 0) return null;

  formats.sort((a, b) => b.height - a.height);
  return {
    url: url.toString(),
    webpageUrl: url.toString(),
    title,
    site: url.hostname.replace(/^www\./, ""),
    ...(thumbnail ? { thumbnail } : {}),
    formats: finalizeRecommended(formats),
  };
}

// ── Unified Pure-JS Edge Inspection Entrypoint ───────────────────────────────

export async function inspectVideoEdge(
  validated: URL,
  rawCookies: string | undefined,
  validateUrl: UrlValidator,
  preferTsOnEdge: boolean,
): Promise<VideoInspectResult> {
  const cookieHeader = normalizeCookieHeader(rawCookies);
  const host = validated.hostname.toLowerCase();

  const baseHeaders: Record<string, string> = {
    "user-agent": DEFAULT_BROWSER_UA,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    ...(cookieHeader ? { cookie: cookieHeader } : {}),
  };

  // 1. Direct MP4 / WebM / Audio / HLS (.m3u8) URLs
  const directOrHls = await extractDirectOrHlsUrl(
    validated,
    baseHeaders,
    validateUrl,
    preferTsOnEdge,
  );
  if (directOrHls) return directOrHls;

  // 2. YouTube
  if (isYouTubeHost(host)) {
    const yt = await extractYouTubeEdge(validated, cookieHeader, validateUrl);
    if (yt) return yt;
  }

  // 3. Vimeo
  if (host === "vimeo.com" || host.endsWith(".vimeo.com")) {
    const vimeo = await extractVimeoEdge(validated, baseHeaders, validateUrl, preferTsOnEdge);
    if (vimeo) return vimeo;
  }

  // 4. Dailymotion
  if (host === "dai.ly" || host === "dailymotion.com" || host.endsWith(".dailymotion.com")) {
    const dm = await extractDailymotionEdge(validated, baseHeaders, validateUrl, preferTsOnEdge);
    if (dm) return dm;
  }

  // 5. Reddit
  if (host === "reddit.com" || host.endsWith(".reddit.com")) {
    const rd = await extractRedditEdge(validated, baseHeaders, validateUrl, preferTsOnEdge);
    if (rd) return rd;
  }

  // 6. Fetch webpage HTML for Pornhub, XVideos, XNXX, and generic HTML5 video pages
  const pageHeaders: Record<string, string> = { ...baseHeaders };
  if (host.includes("pornhub")) {
    const extra = "age_verified=1; accessAgeDisclaimerPH=1";
    pageHeaders["cookie"] = pageHeaders["cookie"] ? `${pageHeaders["cookie"]}; ${extra}` : extra;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  let html = "";
  try {
    const res = await safeEdgeFetch(
      validated,
      { headers: pageHeaders, signal: controller.signal },
      validateUrl,
    );
    if (!res.ok) {
      throw new Error(`The source site returned HTTP ${res.status}.`);
    }
    html = await res.text();
  } finally {
    clearTimeout(timer);
  }

  if (host.includes("pornhub")) {
    const ph = await extractPornhubEdge(validated, html, pageHeaders, validateUrl, preferTsOnEdge);
    if (ph) return ph;
  }

  if (host.includes("xvideos") || host.includes("xnxx")) {
    const xv = await extractXVideosXnxxEdge(
      validated,
      html,
      pageHeaders,
      validateUrl,
      preferTsOnEdge,
    );
    if (xv) return xv;
  }

  const generic = await extractGenericHtmlVideoEdge(
    validated,
    html,
    pageHeaders,
    validateUrl,
    preferTsOnEdge,
  );
  if (generic) return generic;

  throw new Error(
    "No downloadable video streams were found on this page. Check that the link points directly to a video page or media URL.",
  );
}

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import type {
  DownloadFormatKind,
  DownloadJobStage,
  DownloadJobStatus,
  PreparedDownloadMeta,
  StartDownloadResponse,
  VideoFormatOption,
  VideoInspectResult,
} from "./downloader.types";

const YTDLP_ZIPAPP_URL = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp";
const YTDLP_CACHE_PATH = path.join(os.tmpdir(), "streamcheck-yt-dlp");
const STORE_DIR = path.join(os.tmpdir(), "sc-dl-store");

const INSPECT_TIMEOUT_MS = 45_000;
const DOWNLOAD_TIMEOUT_MS = 12 * 60_000;
const DIRECT_PROBE_TIMEOUT_MS = 7_000;
const FFPROBE_TIMEOUT_MS = 15_000;
const MAX_INSPECT_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_COOKIES_BYTES = 512 * 1024;
const TOKEN_TTL_MS = 15 * 60_000;
const JOB_TTL_MS = 20 * 60_000;
const MIN_VALID_MEDIA_BYTES = 1024;

const ALLOWED_EXTS = new Set(["mp4", "webm", "mkv", "mp3", "m4a", "opus"] as const);
export type AllowedExt = "mp4" | "webm" | "mkv" | "mp3" | "m4a" | "opus";

const SAFE_FORMAT_ID_RE = /^(best|bestaudio|direct|[a-zA-Z0-9._+-]{1,64})$/;
const SAFE_TOKEN_RE = /^[a-f0-9]{48}$/;
const SAFE_JOB_ID_RE = /^[a-f0-9]{32}$/;

const ALLOWED_UPSTREAM_HEADERS = new Set([
  "user-agent",
  "referer",
  "accept",
  "accept-language",
  "origin",
  "cookie",
]);

const DEFAULT_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const IGNORED_OUTPUT_EXTS = new Set([
  ".part",
  ".ytdl",
  ".tmp",
  ".json",
  ".vtt",
  ".srt",
  ".ass",
  ".lrc",
  ".jpg",
  ".jpeg",
  ".webp",
  ".png",
  ".m3u8",
  ".mpd",
  ".txt",
  ".description",
]);

export type StoredDownloadToken =
  | {
      type: "file";
      token: string;
      tmpDir: string;
      filePath: string;
      filename: string;
      ext: AllowedExt;
      sizeBytes: number;
      contentType: string;
      expiresAt: number;
    }
  | {
      type: "direct-proxy";
      token: string;
      url: string;
      headers: Record<string, string>;
      filename: string;
      ext: AllowedExt;
      sizeBytes?: number;
      contentType: string;
      expiresAt: number;
    };

type StoredJobRecord = DownloadJobStatus & {
  expiresAt: number;
};

const activeJobControllers = new Map<string, AbortController>();

let resolvedBinPromise: Promise<{ bin: string; prefixArgs: string[] }> | null = null;
let ffmpegAvailable: boolean | null = null;
let ffprobeAvailable: boolean | null = null;
let jsRuntimeArg: string[] | null = null;
let lastSweepAt = 0;

// ── Security: SSRF & Input Validation ────────────────────────────────────────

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

function isPrivateIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (net.isIPv4(ip)) return isPrivateIpv4(ip);
  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice(7);
      if (net.isIPv4(mapped)) return isPrivateIpv4(mapped);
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
  return true;
}

/**
 * Validates that a URL is a public HTTP(S) destination and does not resolve
 * to loopback, private networks, or cloud metadata endpoints.
 */
export async function assertPublicVideoUrl(raw: string): Promise<URL> {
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
  if (net.isIP(unbracketed)) {
    if (isPrivateIp(unbracketed)) {
      throw new Error("Local and private network addresses are not allowed.");
    }
    return parsed;
  }

  let records: { address: string; family: number }[];
  try {
    records = await dns.lookup(unbracketed, { all: true });
  } catch {
    throw new Error(`Could not resolve host "${host}". Check the URL and try again.`);
  }

  if (records.length === 0 || records.some((r) => isPrivateIp(r.address))) {
    throw new Error("Local and private network addresses are not allowed.");
  }

  return parsed;
}

export async function safePublicFetch(
  initialUrl: URL,
  init: Omit<RequestInit, "redirect">,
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
      current = await assertPublicVideoUrl(nextRaw);
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects while fetching media.");
}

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
  if (ALLOWED_EXTS.has(clean as AllowedExt)) return clean as AllowedExt;
  return fallback;
}

export function assertSafeFormatId(raw: string | undefined): string {
  const clean = (raw ?? "best").trim();
  if (!SAFE_FORMAT_ID_RE.test(clean)) {
    throw new Error("Invalid format selection.");
  }
  return clean;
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

function sanitizeUpstreamHeaders(raw: Record<string, string> | undefined): Record<string, string> {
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

// ── Disk-Backed Token & Job Store (Survives Module Reloads & Retries) ────────

async function ensureStoreDir(): Promise<string> {
  await fsp.mkdir(STORE_DIR, { recursive: true, mode: 0o700 });
  return STORE_DIR;
}

function resolveStoreFile(name: string): string {
  const resolved = path.resolve(STORE_DIR, name);
  if (!resolved.startsWith(STORE_DIR + path.sep)) {
    throw new Error("Invalid store path.");
  }
  return resolved;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await ensureStoreDir();
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
  await fsp.rename(tmpPath, filePath);
}

function maybeSweepExpiredStore(): void {
  const now = Date.now();
  if (now - lastSweepAt < 120_000) return;
  lastSweepAt = now;
  void (async () => {
    try {
      const files = await fsp.readdir(STORE_DIR);
      for (const f of files) {
        if (!f.endsWith(".json")) continue;
        const full = resolveStoreFile(f);
        try {
          const raw = await fsp.readFile(full, "utf8");
          const parsed = JSON.parse(raw) as { expiresAt?: number; type?: string; tmpDir?: string };
          if (typeof parsed.expiresAt === "number" && parsed.expiresAt < now) {
            await fsp.rm(full, { force: true }).catch(() => {});
            if (parsed.type === "file" && typeof parsed.tmpDir === "string") {
              await fsp.rm(parsed.tmpDir, { recursive: true, force: true }).catch(() => {});
            }
          }
        } catch {
          const stat = await fsp.stat(full).catch(() => null);
          if (stat && now - stat.mtimeMs > JOB_TTL_MS) {
            await fsp.rm(full, { force: true }).catch(() => {});
          }
        }
      }
    } catch {
      // store dir may not exist yet
    }
  })();
}

async function saveTokenRecord(record: StoredDownloadToken): Promise<void> {
  const filePath = resolveStoreFile(`token-${record.token}.json`);
  await atomicWriteJson(filePath, record);
  maybeSweepExpiredStore();
}

export async function getDownloadToken(token: string): Promise<StoredDownloadToken | null> {
  if (!SAFE_TOKEN_RE.test(token)) return null;
  maybeSweepExpiredStore();
  let filePath: string;
  try {
    filePath = resolveStoreFile(`token-${token}.json`);
  } catch {
    return null;
  }

  let parsed: StoredDownloadToken;
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    parsed = JSON.parse(raw) as StoredDownloadToken;
  } catch {
    return null;
  }

  if (typeof parsed.expiresAt !== "number" || parsed.expiresAt < Date.now()) {
    void fsp.rm(filePath, { force: true }).catch(() => {});
    if (parsed.type === "file") {
      void fsp.rm(parsed.tmpDir, { recursive: true, force: true }).catch(() => {});
    }
    return null;
  }

  if (parsed.type === "file") {
    const resolvedFile = path.resolve(parsed.filePath);
    const resolvedDir = path.resolve(parsed.tmpDir);
    if (!resolvedFile.startsWith(resolvedDir + path.sep) || !fs.existsSync(resolvedFile)) {
      return null;
    }
  }

  return parsed;
}

async function saveJobRecord(record: StoredJobRecord): Promise<void> {
  const filePath = resolveStoreFile(`job-${record.jobId}.json`);
  await atomicWriteJson(filePath, record);
}

export async function getDownloadJob(jobId: string): Promise<DownloadJobStatus | null> {
  if (!SAFE_JOB_ID_RE.test(jobId)) return null;
  maybeSweepExpiredStore();
  let filePath: string;
  try {
    filePath = resolveStoreFile(`job-${jobId}.json`);
  } catch {
    return null;
  }

  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as StoredJobRecord;
    if (typeof parsed.expiresAt === "number" && parsed.expiresAt < Date.now()) {
      void fsp.rm(filePath, { force: true }).catch(() => {});
      return null;
    }
    const { expiresAt: _expiresAt, ...status } = parsed;
    return status;
  } catch {
    return null;
  }
}

export async function cancelDownloadJob(jobId: string): Promise<boolean> {
  if (!SAFE_JOB_ID_RE.test(jobId)) return false;
  const controller = activeJobControllers.get(jobId);
  if (controller) {
    controller.abort();
    activeJobControllers.delete(jobId);
  }
  const existing = await getDownloadJob(jobId);
  if (!existing) return Boolean(controller);
  if (existing.status === "running") {
    await saveJobRecord({
      jobId,
      status: "cancelled",
      stage: "cancelled",
      expiresAt: Date.now() + 5 * 60_000,
    });
  }
  return true;
}

// ── Runtime Binaries: yt-dlp + ffmpeg + ffprobe + JS runtime ─────────────────

function hasExecutable(bin: string, testArgs: string[] = ["--version"]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, testArgs, { stdio: "ignore", shell: false });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

async function detectFfmpeg(): Promise<boolean> {
  if (ffmpegAvailable !== null) return ffmpegAvailable;
  ffmpegAvailable = await hasExecutable("ffmpeg", ["-version"]);
  return ffmpegAvailable;
}

async function detectFfprobe(): Promise<boolean> {
  if (ffprobeAvailable !== null) return ffprobeAvailable;
  ffprobeAvailable = await hasExecutable("ffprobe", ["-version"]);
  return ffprobeAvailable;
}

async function detectJsRuntimeArgs(): Promise<string[]> {
  if (jsRuntimeArg !== null) return jsRuntimeArg;
  if (await hasExecutable("node", ["--version"])) {
    jsRuntimeArg = ["--js-runtimes", "node"];
  } else if (await hasExecutable("bun", ["--version"])) {
    jsRuntimeArg = ["--js-runtimes", "bun"];
  } else {
    jsRuntimeArg = [];
  }
  return jsRuntimeArg;
}

async function resolveYtDlp(): Promise<{ bin: string; prefixArgs: string[] }> {
  if (resolvedBinPromise) return resolvedBinPromise;

  resolvedBinPromise = (async () => {
    const envBin = process.env["YTDLP_PATH"]?.trim();
    if (envBin && (await hasExecutable(envBin))) {
      return { bin: envBin, prefixArgs: [] };
    }

    if (await hasExecutable("yt-dlp")) {
      return { bin: "yt-dlp", prefixArgs: [] };
    }

    const hasPython = await hasExecutable("python3", ["--version"]);
    if (fs.existsSync(YTDLP_CACHE_PATH)) {
      const ok = hasPython
        ? await hasExecutable("python3", [YTDLP_CACHE_PATH, "--version"])
        : await hasExecutable(YTDLP_CACHE_PATH, ["--version"]);
      if (ok) {
        return hasPython
          ? { bin: "python3", prefixArgs: [YTDLP_CACHE_PATH] }
          : { bin: YTDLP_CACHE_PATH, prefixArgs: [] };
      }
    }

    const tmpTarget = `${YTDLP_CACHE_PATH}.${process.pid}.${Date.now()}.tmp`;
    const res = await fetch(YTDLP_ZIPAPP_URL, {
      redirect: "follow",
      headers: { "user-agent": "Streamcheck-Downloader/1.0" },
    });
    if (!res.ok) {
      throw new Error(`Could not initialize video extractor (HTTP ${res.status}).`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 100_000) {
      throw new Error("Video extractor download was incomplete.");
    }
    await fsp.writeFile(tmpTarget, buf, { mode: 0o755 });
    await fsp.rename(tmpTarget, YTDLP_CACHE_PATH);

    return hasPython
      ? { bin: "python3", prefixArgs: [YTDLP_CACHE_PATH] }
      : { bin: YTDLP_CACHE_PATH, prefixArgs: [] };
  })().catch((err) => {
    resolvedBinPromise = null;
    throw err;
  });

  return resolvedBinPromise;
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

function cookieDomainForHost(hostname: string): string {
  const h = hostname.toLowerCase().replace(/^www\./, "");
  if (isYouTubeHost(h)) return ".youtube.com";
  const parts = h.split(".").filter(Boolean);
  if (parts.length >= 2) return `.${parts.slice(-2).join(".")}`;
  return h;
}

function normalizeToNetscapeCookies(raw: string, targetHost: string): string {
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  const lines = trimmed.split(/\r?\n/);
  const looksNetscape =
    /^#\s*(Netscape|HTTP Cookie File)/i.test(lines[0] ?? "") ||
    lines.some((line) => {
      const l = line.trim();
      if (!l || l.startsWith("#")) return false;
      return l.split("\t").length >= 7;
    });
  if (looksNetscape) {
    return trimmed.startsWith("#") ? trimmed : `# Netscape HTTP Cookie File\n${trimmed}`;
  }

  const headerBody = trimmed.replace(/^cookie:\s*/i, "").replace(/[\r\n]+/g, "; ");
  const domain = cookieDomainForHost(targetHost);
  const expiry = Math.floor(Date.now() / 1000) + 86_400 * 30;
  const out: string[] = ["# Netscape HTTP Cookie File"];
  for (const part of headerBody.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || !value || /[\t\r\n]/.test(name) || /[\t\r\n]/.test(value)) continue;
    out.push(`${domain}\tTRUE\t/\tTRUE\t${expiry}\t${name}\t${value}`);
  }
  return out.length > 1 ? out.join("\n") : trimmed;
}

function getServerProxyArgs(): string[] {
  const raw = process.env["YTDLP_PROXY"]?.trim();
  if (!raw) return [];
  try {
    const u = new URL(raw);
    if (
      u.protocol === "http:" ||
      u.protocol === "https:" ||
      u.protocol === "socks5:" ||
      u.protocol === "socks5h:"
    ) {
      return ["--proxy", u.toString()];
    }
  } catch {
    // ignore malformed env var
  }
  return [];
}

async function withTempCookies<T>(
  cookies: string | undefined,
  targetHost: string,
  fn: (cookieArgs: string[]) => Promise<T>,
): Promise<T> {
  const raw = (cookies ?? "").trim() || (process.env["YTDLP_COOKIES"] ?? "").trim();
  if (!raw) return fn([]);
  if (Buffer.byteLength(raw, "utf8") > MAX_COOKIES_BYTES) {
    throw new Error("Cookies file is too large (max 512 KB).");
  }
  const normalized = normalizeToNetscapeCookies(raw, targetHost);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "sc-ck-"));
  const filePath = path.join(dir, "cookies.txt");
  try {
    await fsp.writeFile(filePath, normalized, { encoding: "utf8", mode: 0o600 });
    return await fn(["--cookies", filePath]);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function runYtDlpCapture(
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let settled = false;

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else {
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      }
    };

    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    };

    const onAbort = () => {
      killChild();
      finish(new Error("Download cancelled."));
    };

    if (signal?.aborted) {
      killChild();
      finish(new Error("Download cancelled."));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finish(new Error("The video site took too long to respond. Try again."));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutLen += chunk.length;
      if (stdoutLen > MAX_INSPECT_STDOUT_BYTES) {
        killChild();
        finish(new Error("Video metadata response was too large."));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 64) stderrChunks.push(chunk);
    });

    child.on("error", (err) => finish(err));

    child.on("close", (code) => {
      if (code === 0) {
        finish(null);
      } else {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8");
        finish(new Error(friendlyYtDlpError(stderrText)));
      }
    });
  });
}

type ProgressCallback = (update: {
  stage: DownloadJobStage;
  percent?: number;
  speed?: string;
  eta?: string;
}) => void;

function parseYtDlpProgressLine(rawLine: string, onProgress: ProgressCallback): void {
  const line = rawLine.trim();
  if (!line) return;

  if (/^\[(Merger|FixupM3u8|FixupMP4|VideoRemuxer)\]/i.test(line)) {
    onProgress({ stage: "merging", percent: 99 });
    return;
  }
  if (/^\[ExtractAudio\]/i.test(line)) {
    onProgress({ stage: "converting", percent: 99 });
    return;
  }

  if (line.startsWith("[download]")) {
    const pctMatch = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line);
    if (!pctMatch) return;
    const rawPct = Number(pctMatch[1]);
    if (!Number.isFinite(rawPct)) return;
    const percent = Math.max(0, Math.min(99, Math.round(rawPct * 10) / 10));

    const speedMatch = /\bat\s+([^\s]+?\/s)\b/i.exec(line);
    const rawSpeed = speedMatch?.[1];
    const speed = rawSpeed && !/unknown|n\/a/i.test(rawSpeed) ? rawSpeed : undefined;

    const etaMatch = /\bETA\s+([0-9:]+)\b/i.exec(line);
    const rawEta = etaMatch?.[1];
    const eta = rawEta && rawEta !== "Unknown" ? rawEta : undefined;

    onProgress({
      stage: "downloading",
      percent,
      ...(speed ? { speed } : {}),
      ...(eta ? { eta } : {}),
    });
  }
}

function runYtDlpDownload(
  bin: string,
  args: string[],
  timeoutMs: number,
  onProgress: ProgressCallback,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });

    const stderrTail: string[] = [];
    let stdoutLineBuf = "";
    let stderrLineBuf = "";
    let settled = false;

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };

    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    };

    const onAbort = () => {
      killChild();
      finish(new Error("Download cancelled."));
    };

    if (signal?.aborted) {
      killChild();
      finish(new Error("Download cancelled."));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finish(new Error("Download timed out on the server. Try a lower resolution or retry."));
    }, timeoutMs);

    const handleLines = (chunk: Buffer, isStderr: boolean) => {
      const text = chunk.toString("utf8");
      const combined = (isStderr ? stderrLineBuf : stdoutLineBuf) + text;
      const parts = combined.split(/[\r\n]+/);
      const tail = parts.pop() ?? "";
      if (isStderr) stderrLineBuf = tail.slice(-512);
      else stdoutLineBuf = tail.slice(-512);

      for (const line of parts) {
        parseYtDlpProgressLine(line, onProgress);
        if (isStderr && line.trim()) {
          stderrTail.push(line.trim());
          if (stderrTail.length > 40) stderrTail.shift();
        }
      }
    };

    child.stdout.on("data", (chunk: Buffer) => handleLines(chunk, false));
    child.stderr.on("data", (chunk: Buffer) => handleLines(chunk, true));
    child.on("error", (err) => finish(err));

    child.on("close", (code) => {
      if (stderrLineBuf.trim()) stderrTail.push(stderrLineBuf.trim());
      if (code === 0) {
        finish(null);
      } else {
        finish(new Error(friendlyYtDlpError(stderrTail.join("\n"))));
      }
    });
  });
}

function friendlyYtDlpError(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errLine =
    [...lines].reverse().find((l) => /^ERROR:/i.test(l)) ??
    lines[lines.length - 1] ??
    "Could not extract video from this URL.";

  const cleaned = errLine
    .replace(/^ERROR:\s*/i, "")
    .replace(/^\[[^\]]+\]\s*[^:]+:\s*/, "")
    .trim();

  if (/sign in to confirm|not a bot|cookies/i.test(cleaned)) {
    return "This video requires sign-in or bot verification on the source site and cannot be fetched anonymously.";
  }
  if (/unsupported url/i.test(cleaned)) {
    return "No downloadable video was found at this URL. Check that it links directly to a video page or media file.";
  }
  if (/private video|unavailable|removed|geo|not available in your country/i.test(cleaned)) {
    return cleaned.slice(0, 220);
  }
  return cleaned.slice(0, 240) || "Could not extract video from this URL.";
}

async function verifyMediaFile(filePath: string, mode: DownloadFormatKind): Promise<number> {
  const stat = await fsp.stat(filePath);
  if (!stat.isFile() || stat.size < MIN_VALID_MEDIA_BYTES) {
    throw new Error(
      "The downloaded file was empty or incomplete. Try another resolution or check the source URL.",
    );
  }

  const hasProbe = await detectFfprobe();
  if (!hasProbe) return stat.size;

  const probeJson = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=size,duration:stream=codec_type",
        "-of",
        "json",
        filePath,
      ],
      { shell: false, stdio: ["ignore", "pipe", "pipe"] },
    );

    const chunks: Buffer[] = [];
    let settled = false;
    const done = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      done(new Error("Media verification timed out."));
    }, FFPROBE_TIMEOUT_MS);

    child.stdout.on("data", (c: Buffer) => {
      if (chunks.length < 128) chunks.push(c);
    });
    child.on("error", (e) => done(e));
    child.on("close", (code) => {
      if (code === 0) done(null);
      else done(new Error("Downloaded output is not a valid playable media file."));
    });
  });

  let parsed: { streams?: Array<{ codec_type?: string }> };
  try {
    parsed = JSON.parse(probeJson) as typeof parsed;
  } catch {
    throw new Error("Downloaded output could not be verified as a valid media file.");
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const hasVideo = streams.some((s) => s.codec_type === "video");
  const hasAudio = streams.some((s) => s.codec_type === "audio");

  if (mode === "video" && !hasVideo) {
    throw new Error("The source did not return a valid video stream for this option.");
  }
  if (mode === "audio" && !hasAudio) {
    throw new Error("The source did not return a valid audio stream for this option.");
  }

  return stat.size;
}

// ── Metadata Extraction & Resolution Grouping ────────────────────────────────

type RawYtDlpFormat = {
  format_id?: string;
  url?: string;
  ext?: string;
  vcodec?: string | null;
  acodec?: string | null;
  height?: number | null;
  width?: number | null;
  fps?: number | null;
  tbr?: number | null;
  vbr?: number | null;
  abr?: number | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  protocol?: string;
  format_note?: string;
  http_headers?: Record<string, string>;
  has_drm?: boolean | string;
};

type RawYtDlpInfo = {
  title?: string;
  fulltitle?: string;
  uploader?: string;
  channel?: string;
  extractor_key?: string;
  extractor?: string;
  duration?: number | null;
  thumbnail?: string;
  webpage_url?: string;
  url?: string;
  format_id?: string;
  ext?: string;
  protocol?: string;
  vcodec?: string | null;
  acodec?: string | null;
  height?: number | null;
  width?: number | null;
  filesize?: number | null;
  http_headers?: Record<string, string>;
  formats?: RawYtDlpFormat[];
  entries?: RawYtDlpInfo[];
};

const AUDIO_ONLY_EXTS = new Set(["mp3", "m4a", "opus", "ogg", "aac", "wav", "flac"]);
const VIDEO_CONTAINER_EXTS = new Set(["mp4", "webm", "mkv", "mov", "flv", "ts", "m4v", "3gp"]);

function isAudioOnlyFormat(f: RawYtDlpFormat): boolean {
  const ext = (f.ext ?? "").toLowerCase();
  if (f.vcodec === "none") return f.acodec !== "none";
  if (AUDIO_ONLY_EXTS.has(ext) && !f.height) return f.acodec !== "none";
  return false;
}

function formatHasVideo(f: RawYtDlpFormat): boolean {
  if (f.vcodec === "none") return false;
  const ext = (f.ext ?? "").toLowerCase();
  if (AUDIO_ONLY_EXTS.has(ext) && !f.height) return false;
  return (
    Boolean(f.vcodec && f.vcodec !== "none") ||
    Boolean(f.height && f.height > 0) ||
    VIDEO_CONTAINER_EXTS.has(ext)
  );
}

/**
 * In yt-dlp metadata, `acodec === "none"` explicitly marks a video-only track,
 * while `null`/`undefined` on progressive MP4/WebM containers (e.g., generic
 * direct MP4s, Pornhub, XVideos) indicates a combined audio+video stream whose
 * codec metadata was not reported by the site.
 */
function formatHasAudio(f: RawYtDlpFormat): boolean {
  return f.acodec !== "none";
}

function isManifestFormat(f: RawYtDlpFormat): boolean {
  const proto = (f.protocol ?? "").toLowerCase();
  if (
    proto.includes("m3u8") ||
    proto.includes("dash") ||
    proto.includes("f4m") ||
    proto.includes("ism") ||
    proto.includes("rtmp")
  ) {
    return true;
  }
  const url = (f.url ?? "").toLowerCase();
  if (!url) return true;
  if (/\.(m3u8|mpd|ism)(\?|#|$)/i.test(url) || url.includes(".m3u8")) {
    return true;
  }
  return false;
}

function isDirectProgressiveFormat(f: RawYtDlpFormat, needsMerge: boolean): boolean {
  if (needsMerge) return false;
  if (f.has_drm) return false;
  if (!f.url || typeof f.url !== "string") return false;
  const proto = (f.protocol ?? "").toLowerCase();
  if (proto !== "http" && proto !== "https") return false;
  if (isManifestFormat(f)) return false;
  const ext = (f.ext ?? "").toLowerCase();
  if (!ALLOWED_EXTS.has(ext as AllowedExt)) return false;
  return true;
}

function resolutionBadge(height: number): string {
  if (height >= 2160) return `${height}p · 4K`;
  if (height >= 1440) return `${height}p · 2K`;
  if (height >= 1080) return `${height}p · Full HD`;
  if (height >= 720) return `${height}p · HD`;
  if (height >= 480) return `${height}p · SD`;
  return `${height}p`;
}

function shortCodecName(raw: string | null | undefined): string {
  if (!raw || raw === "none") return "";
  const lower = raw.toLowerCase();
  if (lower.startsWith("avc1") || lower.includes("h264")) return "H.264";
  if (lower.startsWith("hev1") || lower.startsWith("hvc1") || lower.includes("h265")) return "HEVC";
  if (lower.startsWith("av01")) return "AV1";
  if (lower.startsWith("vp9") || lower.startsWith("vp09")) return "VP9";
  if (lower.startsWith("mp4a")) return "AAC";
  if (lower.includes("opus")) return "Opus";
  if (lower.includes("mp3")) return "MP3";
  return raw.split(".")[0]?.toUpperCase() ?? "";
}

function estimateBytes(f: RawYtDlpFormat, durationSec?: number): number | undefined {
  if (typeof f.filesize === "number" && f.filesize > 0) return Math.round(f.filesize);
  if (typeof f.filesize_approx === "number" && f.filesize_approx > 0) {
    return Math.round(f.filesize_approx);
  }
  const kbps = f.tbr ?? (f.vbr ?? 0) + (f.abr ?? 0);
  if (typeof kbps === "number" && kbps > 0 && durationSec && durationSec > 0) {
    return Math.round(((kbps * 1000) / 8) * durationSec);
  }
  return undefined;
}

function scoreVideoCandidate(f: RawYtDlpFormat): number {
  let score = 0;
  const hasAudio = formatHasAudio(f);
  if (hasAudio) score += 100;
  // Strongly prefer direct progressive HTTP(S) MP4/WebM over HLS/DASH so downloads start instantly.
  if (isDirectProgressiveFormat(f, !hasAudio)) score += 180;
  if (f.ext === "mp4") score += 45;
  else if (f.ext === "webm") score += 20;
  const vc = (f.vcodec ?? "").toLowerCase();
  if (vc.startsWith("avc1") || vc.includes("h264")) score += 35;
  else if (vc.startsWith("vp9") || vc.startsWith("vp09")) score += 20;
  else if (vc.startsWith("av01")) score += 10;
  if (typeof f.fps === "number" && f.fps >= 50) score += 10;
  if (typeof f.tbr === "number" && f.tbr > 0) score += Math.min(f.tbr / 500, 15);
  return score;
}

function pickBestAudio(formats: RawYtDlpFormat[]): {
  m4a?: RawYtDlpFormat;
  best?: RawYtDlpFormat;
} {
  const audioOnly = formats.filter(
    (f) => f.format_id && SAFE_FORMAT_ID_RE.test(f.format_id) && isAudioOnlyFormat(f),
  );
  if (audioOnly.length === 0) return {};

  const byScore = (a: RawYtDlpFormat, b: RawYtDlpFormat) => {
    const directDiff =
      (isDirectProgressiveFormat(b, false) ? 1000 : 0) -
      (isDirectProgressiveFormat(a, false) ? 1000 : 0);
    if (directDiff !== 0) return directDiff;
    return (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0);
  };

  const m4aList = audioOnly
    .filter((f) => f.ext === "m4a" || (f.acodec ?? "").toLowerCase().startsWith("mp4a"))
    .sort(byScore);
  const allSorted = [...audioOnly].sort(byScore);

  return {
    ...(m4aList[0] ? { m4a: m4aList[0] } : {}),
    ...(allSorted[0] ? { best: allSorted[0] } : {}),
  };
}

async function registerDirectProxyToken(params: {
  url: string;
  headers?: Record<string, string>;
  title: string;
  ext: AllowedExt;
  sizeBytes?: number;
}): Promise<string | undefined> {
  try {
    const validated = await assertPublicVideoUrl(params.url);
    const token = crypto.randomBytes(24).toString("hex");
    const filename = safeDownloadFilename(params.title, params.ext);
    await saveTokenRecord({
      type: "direct-proxy",
      token,
      url: validated.toString(),
      headers: sanitizeUpstreamHeaders(params.headers),
      filename,
      ext: params.ext,
      ...(params.sizeBytes ? { sizeBytes: params.sizeBytes } : {}),
      contentType: contentTypeForExt(params.ext),
      expiresAt: Date.now() + TOKEN_TTL_MS,
    });
    return token;
  } catch {
    return undefined;
  }
}

async function buildFormatOptions(
  info: RawYtDlpInfo,
  title: string,
  canMerge: boolean,
): Promise<VideoFormatOption[]> {
  const durationSec =
    typeof info.duration === "number" && Number.isFinite(info.duration) && info.duration > 0
      ? info.duration
      : undefined;

  const sourceFormats: RawYtDlpFormat[] =
    Array.isArray(info.formats) && info.formats.length > 0
      ? info.formats
      : info.url
        ? [
            {
              format_id: info.format_id ?? "best",
              url: info.url,
              ...(info.ext ? { ext: info.ext } : {}),
              ...(info.protocol ? { protocol: info.protocol } : {}),
              ...(info.vcodec !== undefined ? { vcodec: info.vcodec } : {}),
              ...(info.acodec !== undefined ? { acodec: info.acodec } : {}),
              ...(info.height !== undefined ? { height: info.height } : {}),
              ...(info.width !== undefined ? { width: info.width } : {}),
              ...(info.filesize !== undefined ? { filesize: info.filesize } : {}),
              ...(info.http_headers ? { http_headers: info.http_headers } : {}),
            },
          ]
        : [];

  const rawFormats = sourceFormats.filter(
    (f) =>
      typeof f.format_id === "string" &&
      SAFE_FORMAT_ID_RE.test(f.format_id) &&
      !f.has_drm &&
      f.ext !== "mhtml" &&
      f.vcodec !== "images" &&
      !(f.format_note ?? "").toLowerCase().includes("storyboard"),
  );

  const { m4a: bestM4aAudio, best: bestAnyAudio } = pickBestAudio(rawFormats);
  const bestAudio = bestM4aAudio ?? bestAnyAudio;
  const bestAudioBytes = bestAudio ? estimateBytes(bestAudio, durationSec) : undefined;

  const byHeight = new Map<number, RawYtDlpFormat[]>();
  const unknownHeightVideos: RawYtDlpFormat[] = [];

  for (const f of rawFormats) {
    if (!formatHasVideo(f)) continue;
    const hasAudio = formatHasAudio(f);
    if (!hasAudio && (!canMerge || !bestAudio?.format_id)) continue;

    const h = typeof f.height === "number" && f.height > 0 ? Math.round(f.height) : 0;
    if (h > 0) {
      const bucket = byHeight.get(h);
      if (bucket) bucket.push(f);
      else byHeight.set(h, [f]);
    } else {
      unknownHeightVideos.push(f);
    }
  }

  const videoOptions: VideoFormatOption[] = [];
  const sortedHeights = [...byHeight.keys()].sort((a, b) => b - a);
  const directTokenTasks: Array<Promise<void>> = [];

  for (const height of sortedHeights) {
    const candidates = byHeight.get(height) ?? [];
    const sorted = [...candidates].sort((a, b) => scoreVideoCandidate(b) - scoreVideoCandidate(a));
    const chosen = sorted[0];
    if (!chosen?.format_id) continue;

    const hasAudio = formatHasAudio(chosen);
    const needsMerge = !hasAudio;

    const audioPartner =
      needsMerge && bestAudio?.format_id
        ? chosen.ext === "mp4" && bestM4aAudio?.format_id
          ? bestM4aAudio
          : bestAudio
        : undefined;

    const formatId =
      needsMerge && audioPartner?.format_id
        ? `${chosen.format_id}+${audioPartner.format_id}`
        : chosen.format_id;

    if (!SAFE_FORMAT_ID_RE.test(formatId)) continue;

    const outExt: AllowedExt = needsMerge ? "mp4" : normalizeAllowedExt(chosen.ext, "mp4");
    const isInstant = isDirectProgressiveFormat(chosen, needsMerge);

    const vSize = estimateBytes(chosen, durationSec);
    const aSize = needsMerge
      ? audioPartner
        ? estimateBytes(audioPartner, durationSec)
        : bestAudioBytes
      : 0;
    const totalSize = vSize !== undefined ? vSize + (aSize ?? 0) : undefined;

    const vCodec = shortCodecName(chosen.vcodec);
    const aCodec = shortCodecName(hasAudio ? chosen.acodec : audioPartner?.acodec);
    const fps =
      typeof chosen.fps === "number" && chosen.fps > 0 ? Math.round(chosen.fps) : undefined;

    const streamTag = isInstant
      ? "Instant stream"
      : needsMerge
        ? "Merged video + audio"
        : isManifestFormat(chosen)
          ? "Fast HLS remux"
          : "Server prepared";

    const detailParts = [
      outExt.toUpperCase(),
      vCodec && aCodec ? `${vCodec} + ${aCodec}` : vCodec || aCodec,
      fps && fps >= 48 ? `${fps}fps` : "",
      streamTag,
    ].filter(Boolean);

    const option: VideoFormatOption = {
      key: `v-${height}-${formatId}`,
      formatId,
      kind: "video",
      qualityLabel: resolutionBadge(height),
      detail: detailParts.join(" · "),
      height,
      ...(typeof chosen.width === "number" && chosen.width > 0 ? { width: chosen.width } : {}),
      ...(fps ? { fps } : {}),
      ext: outExt,
      ...(totalSize ? { sizeBytes: totalSize } : {}),
      ...(typeof chosen.tbr === "number" && chosen.tbr > 0
        ? { bitrateKbps: Math.round(chosen.tbr) }
        : {}),
      needsMerge,
    };

    if (isInstant && chosen.url) {
      const mergedHeaders = { ...(info.http_headers ?? {}), ...(chosen.http_headers ?? {}) };
      directTokenTasks.push(
        registerDirectProxyToken({
          url: chosen.url,
          headers: mergedHeaders,
          title,
          ext: outExt,
          ...(totalSize ? { sizeBytes: totalSize } : {}),
        }).then((token) => {
          if (token) option.directToken = token;
        }),
      );
    }

    videoOptions.push(option);
  }

  if (videoOptions.length === 0) {
    const bestUnknown = unknownHeightVideos.sort(
      (a, b) => scoreVideoCandidate(b) - scoreVideoCandidate(a),
    )[0];
    const ext = normalizeAllowedExt(bestUnknown?.ext, "mp4");
    const size = bestUnknown ? estimateBytes(bestUnknown, durationSec) : undefined;
    const isInstant = Boolean(bestUnknown && isDirectProgressiveFormat(bestUnknown, false));

    const fallbackOption: VideoFormatOption = {
      key: "v-best",
      formatId:
        bestUnknown?.format_id && SAFE_FORMAT_ID_RE.test(bestUnknown.format_id)
          ? bestUnknown.format_id
          : "best",
      kind: "video",
      qualityLabel: "Best available quality",
      detail: `${ext.toUpperCase()} · ${isInstant ? "Instant stream" : "Auto-selected best stream"}`,
      height: 0,
      ext,
      ...(size ? { sizeBytes: size } : {}),
      needsMerge: !isInstant,
      recommended: true,
    };

    if (isInstant && bestUnknown?.url) {
      const mergedHeaders = { ...(info.http_headers ?? {}), ...(bestUnknown.http_headers ?? {}) };
      directTokenTasks.push(
        registerDirectProxyToken({
          url: bestUnknown.url,
          headers: mergedHeaders,
          title,
          ext,
          ...(size ? { sizeBytes: size } : {}),
        }).then((token) => {
          if (token) fallbackOption.directToken = token;
        }),
      );
    }

    videoOptions.push(fallbackOption);
  } else {
    const preferred =
      videoOptions.find((v) => v.height === 1080) ??
      videoOptions.find((v) => v.height === 720) ??
      videoOptions[0];
    if (preferred) preferred.recommended = true;
  }

  // Audio-only options
  const audioOptions: VideoFormatOption[] = [];
  const audioBitrate = bestAnyAudio?.abr ?? bestAnyAudio?.tbr;
  const audioSize = bestAnyAudio ? estimateBytes(bestAnyAudio, durationSec) : undefined;

  if (canMerge) {
    audioOptions.push({
      key: "a-mp3",
      formatId: "bestaudio",
      kind: "audio",
      qualityLabel: "Audio · MP3",
      detail: [
        "MP3",
        audioBitrate ? `~${Math.round(audioBitrate)} kbps` : "High quality",
        "Converted via FFmpeg",
      ].join(" · "),
      height: 0,
      ext: "mp3",
      ...(audioSize ? { sizeBytes: audioSize } : {}),
      ...(audioBitrate ? { bitrateKbps: Math.round(audioBitrate) } : {}),
      needsMerge: true,
    });
  }

  if (bestM4aAudio?.format_id || canMerge) {
    const m4aKbps = bestM4aAudio?.abr ?? bestM4aAudio?.tbr ?? audioBitrate;
    const m4aSize = bestM4aAudio ? estimateBytes(bestM4aAudio, durationSec) : audioSize;
    const m4aInstant = Boolean(bestM4aAudio && isDirectProgressiveFormat(bestM4aAudio, false));
    const m4aOpt: VideoFormatOption = {
      key: "a-m4a",
      formatId: bestM4aAudio?.format_id ?? "bestaudio",
      kind: "audio",
      qualityLabel: "Audio · M4A",
      detail: [
        "M4A · AAC",
        m4aKbps ? `${Math.round(m4aKbps)} kbps` : "Original audio",
        m4aInstant ? "Instant stream" : "FFmpeg extract",
      ].join(" · "),
      height: 0,
      ext: "m4a",
      ...(m4aSize ? { sizeBytes: m4aSize } : {}),
      ...(m4aKbps ? { bitrateKbps: Math.round(m4aKbps) } : {}),
      needsMerge: !m4aInstant,
    };

    if (m4aInstant && bestM4aAudio?.url) {
      const mergedHeaders = { ...(info.http_headers ?? {}), ...(bestM4aAudio.http_headers ?? {}) };
      directTokenTasks.push(
        registerDirectProxyToken({
          url: bestM4aAudio.url,
          headers: mergedHeaders,
          title,
          ext: "m4a",
          ...(m4aSize ? { sizeBytes: m4aSize } : {}),
        }).then((token) => {
          if (token) m4aOpt.directToken = token;
        }),
      );
    }

    audioOptions.push(m4aOpt);
  }

  await Promise.all(directTokenTasks);
  return [...videoOptions, ...audioOptions];
}

async function probeDirectMediaFallback(url: URL): Promise<VideoInspectResult | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await safePublicFetch(url, {
      method: "HEAD",
      signal: controller.signal,
      headers: { "user-agent": DEFAULT_BROWSER_UA },
    });
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();

    const isManifest =
      ct.includes("mpegurl") || ct.includes("dash+xml") || /\.(m3u8|mpd)(\?|$)/i.test(url.pathname);
    const isDirectVideo =
      !isManifest && (ct.startsWith("video/") || /\.(mp4|webm|mkv|mov)(\?|$)/i.test(url.pathname));
    const isDirectAudio =
      !isManifest && (ct.startsWith("audio/") || /\.(mp3|m4a|opus|ogg)(\?|$)/i.test(url.pathname));

    if (!isManifest && !isDirectVideo && !isDirectAudio) return null;

    const rawName = decodeURIComponent(url.pathname.split("/").pop() || "video").replace(
      /\.[a-z0-9]{2,5}$/i,
      "",
    );
    const title = rawName || url.hostname;

    if (isManifest) {
      // HLS / DASH manifests must ALWAYS be assembled via yt-dlp + ffmpeg, never saved as raw text.
      return {
        url: url.toString(),
        webpageUrl: url.toString(),
        title,
        site: url.hostname,
        formats: [
          {
            key: "hls-best",
            formatId: "best",
            kind: "video",
            qualityLabel: "Best available quality",
            detail: "MP4 · Fast HLS remux",
            height: 0,
            ext: "mp4",
            needsMerge: true,
            recommended: true,
          },
        ],
      };
    }

    const contentLength = Number(res.headers.get("content-length") ?? "0");
    const sizeBytes =
      Number.isFinite(contentLength) && contentLength >= MIN_VALID_MEDIA_BYTES
        ? contentLength
        : undefined;
    const ext: AllowedExt = isDirectAudio
      ? ct.includes("mpeg") || /\.mp3$/i.test(url.pathname)
        ? "mp3"
        : "m4a"
      : ct.includes("webm") || /\.webm$/i.test(url.pathname)
        ? "webm"
        : "mp4";

    const directToken = await registerDirectProxyToken({
      url: url.toString(),
      title,
      ext,
      ...(sizeBytes ? { sizeBytes } : {}),
    });

    return {
      url: url.toString(),
      webpageUrl: url.toString(),
      title,
      site: url.hostname,
      formats: [
        {
          key: "direct-source",
          formatId: "direct",
          kind: isDirectAudio ? "audio" : "video",
          qualityLabel: isDirectAudio ? `Direct Audio · ${ext.toUpperCase()}` : "Original Quality",
          detail: `${ext.toUpperCase()} · Instant stream`,
          height: 0,
          ext,
          ...(sizeBytes ? { sizeBytes } : {}),
          needsMerge: false,
          recommended: true,
          ...(directToken ? { directToken } : {}),
        },
      ],
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYouTubeOembedFallback(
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
      headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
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

export async function inspectVideo(rawUrl: string, cookies?: string): Promise<VideoInspectResult> {
  const validated = await assertPublicVideoUrl(rawUrl);
  const [{ bin, prefixArgs }, canMerge, jsArgs] = await Promise.all([
    resolveYtDlp(),
    detectFfmpeg(),
    detectJsRuntimeArgs(),
  ]);
  const proxyArgs = getServerProxyArgs();
  const hasCookies = Boolean((cookies ?? "").trim() || (process.env["YTDLP_COOKIES"] ?? "").trim());

  try {
    const { stdout } = await withTempCookies(cookies, validated.hostname, (cookieArgs) => {
      const args = [
        ...prefixArgs,
        "-4",
        "--ignore-config",
        "--dump-single-json",
        "--no-playlist",
        "--no-warnings",
        "--skip-download",
        "--socket-timeout",
        "20",
        ...jsArgs,
        ...proxyArgs,
        ...cookieArgs,
        "--",
        validated.toString(),
      ];
      return runYtDlpCapture(bin, args, INSPECT_TIMEOUT_MS);
    });
    const parsed = JSON.parse(stdout) as RawYtDlpInfo;
    const info = Array.isArray(parsed.entries) && parsed.entries[0] ? parsed.entries[0] : parsed;

    const title = (info.title ?? info.fulltitle ?? validated.hostname).trim() || "Untitled video";
    const uploader = (info.uploader ?? info.channel ?? "").trim() || undefined;
    const site = (info.extractor_key ?? info.extractor ?? validated.hostname).trim();
    const durationSec =
      typeof info.duration === "number" && Number.isFinite(info.duration) && info.duration > 0
        ? Math.round(info.duration)
        : undefined;
    const thumbnail = sanitizeHttpThumbnail(info.thumbnail);
    const webpageUrl = sanitizeHttpThumbnail(info.webpage_url) ?? validated.toString();
    const formats = await buildFormatOptions(info, title, canMerge);

    return {
      url: validated.toString(),
      webpageUrl,
      title,
      ...(uploader ? { uploader } : {}),
      site,
      ...(durationSec ? { durationSec } : {}),
      ...(thumbnail ? { thumbnail } : {}),
      formats,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (/sign-in|bot|cookies/i.test(message) && isYouTubeHost(validated.hostname)) {
      const ytPreview = await fetchYouTubeOembedFallback(validated, hasCookies);
      if (ytPreview) return ytPreview;
    }
    const direct = await probeDirectMediaFallback(validated);
    if (direct) return direct;
    throw err instanceof Error ? err : new Error("Could not inspect this video URL.");
  }
}

// ── Fast Instant Direct Verification + Async Server-Side Prepare Jobs ────────

function parseContentRangeTotal(header: string | null): number | undefined {
  if (!header) return undefined;
  const match = /\/\s*(\d+)$/.exec(header.trim());
  if (!match) return undefined;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

/**
 * Verifies a server-issued direct-proxy token against the upstream CDN with a
 * lightweight HEAD / 1-byte Range probe (~150–300ms). Returns ready download
 * metadata if the direct stream is live and valid, or null to trigger the
 * yt-dlp fallback job.
 */
async function tryVerifyDirectToken(
  directToken: string,
  customTitle?: string,
): Promise<PreparedDownloadMeta | null> {
  const entry = await getDownloadToken(directToken);
  if (!entry || entry.type !== "direct-proxy") return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DIRECT_PROBE_TIMEOUT_MS);

  try {
    const validated = await assertPublicVideoUrl(entry.url);
    let res = await safePublicFetch(validated, {
      method: "HEAD",
      headers: entry.headers,
      signal: controller.signal,
    });

    if (res.status === 405 || res.status === 403 || res.status === 501 || res.status === 400) {
      await res.body?.cancel().catch(() => {});
      res = await safePublicFetch(validated, {
        method: "GET",
        headers: { ...entry.headers, range: "bytes=0-1023" },
        signal: controller.signal,
      });
    }

    const okStatus = res.status === 200 || res.status === 206;
    const ct = res.headers.get("content-type");
    const totalFromRange = parseContentRangeTotal(res.headers.get("content-range"));
    const clRaw = Number(res.headers.get("content-length") ?? "0");
    const detectedSize =
      totalFromRange ??
      (res.status === 200 && Number.isFinite(clRaw) && clRaw > 0 ? clRaw : undefined) ??
      entry.sizeBytes;

    await res.body?.cancel().catch(() => {});

    if (!okStatus) return null;
    if (isRejectedMediaContentType(ct)) return null;
    if (detectedSize !== undefined && detectedSize < MIN_VALID_MEDIA_BYTES) return null;

    const finalFilename = customTitle?.trim()
      ? safeDownloadFilename(customTitle, entry.ext)
      : entry.filename;

    // Refresh TTL and store updated filename/size on disk.
    await saveTokenRecord({
      ...entry,
      filename: finalFilename,
      ...(detectedSize ? { sizeBytes: detectedSize } : {}),
      expiresAt: Date.now() + TOKEN_TTL_MS,
    });

    return {
      token: entry.token,
      filename: finalFilename,
      ...(detectedSize ? { sizeBytes: detectedSize } : {}),
      contentType: entry.contentType,
      instant: true,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function pickProducedMediaFile(
  tmpDir: string,
  targetExt: AllowedExt,
): Promise<{ filePath: string; actualExt: AllowedExt }> {
  const entries = await fsp.readdir(tmpDir);
  const candidates: Array<{ name: string; fullPath: string; size: number; ext: string }> = [];

  for (const name of entries) {
    const ext = path.extname(name).toLowerCase();
    if (IGNORED_OUTPUT_EXTS.has(ext)) continue;
    const fullPath = path.resolve(tmpDir, name);
    if (!fullPath.startsWith(tmpDir + path.sep)) continue;
    const stat = await fsp.stat(fullPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size === 0) continue;
    candidates.push({ name, fullPath, size: stat.size, ext });
  }

  if (candidates.length === 0) {
    throw new Error("Download finished without producing a media file.");
  }

  // Prefer the final merged `media.<targetExt>` file if it exists and is substantial,
  // otherwise pick the largest real media file in the temp directory.
  const exactMerged = candidates.find(
    (c) => c.name === `media.${targetExt}` && c.size >= MIN_VALID_MEDIA_BYTES,
  );
  const chosen = exactMerged ?? [...candidates].sort((a, b) => b.size - a.size)[0];
  if (!chosen) {
    throw new Error("Download finished without producing a media file.");
  }

  const actualExt = normalizeAllowedExt(chosen.ext, targetExt);
  return { filePath: chosen.fullPath, actualExt };
}

async function runPreparePipeline(
  params: {
    url: string;
    formatId: string;
    ext: AllowedExt;
    title?: string;
    mode: DownloadFormatKind;
    cookies?: string;
  },
  onProgress: ProgressCallback,
  signal: AbortSignal,
): Promise<PreparedDownloadMeta> {
  const validated = await assertPublicVideoUrl(params.url);
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "sc-dl-"));

  try {
    if (params.formatId === "direct") {
      onProgress({ stage: "downloading", percent: 0 });
      const res = await safePublicFetch(validated, {
        signal,
        headers: { "user-agent": DEFAULT_BROWSER_UA },
      });
      if (!res.ok || !res.body) {
        throw new Error(`Direct media download failed (HTTP ${res.status}).`);
      }
      if (isRejectedMediaContentType(res.headers.get("content-type"))) {
        throw new Error("The link returned a web page or playlist instead of a direct media file.");
      }

      const totalBytes = Number(res.headers.get("content-length") ?? "0");
      const outPath = path.join(tmpDir, `media.${params.ext}`);
      const writer = fs.createWriteStream(outPath);
      const reader = res.body.getReader();
      let downloaded = 0;

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            downloaded += value.byteLength;
            if (totalBytes > 0) {
              const pct = Math.min(99, Math.round((downloaded / totalBytes) * 100));
              onProgress({ stage: "downloading", percent: pct });
            }
            if (!writer.write(value)) {
              await new Promise<void>((r) => writer.once("drain", r));
            }
          }
        }
      } finally {
        writer.end();
      }
      await new Promise<void>((resolve, reject) => {
        writer.on("finish", () => resolve());
        writer.on("error", reject);
      });

      onProgress({ stage: "verifying", percent: 99 });
      const verifiedSize = await verifyMediaFile(outPath, params.mode);
      const filename = safeDownloadFilename(params.title, params.ext);
      return registerPreparedDiskFile(tmpDir, outPath, filename, params.ext, verifiedSize);
    }

    const [{ bin, prefixArgs }, canMerge, jsArgs] = await Promise.all([
      resolveYtDlp(),
      detectFfmpeg(),
      detectJsRuntimeArgs(),
    ]);

    const outTemplate = path.join(tmpDir, "media.%(ext)s");
    const proxyArgs = getServerProxyArgs();
    const args: string[] = [
      ...prefixArgs,
      "-4",
      "--ignore-config",
      "--no-playlist",
      "--no-warnings",
      "--no-part",
      "--newline",
      "--progress",
      "-N",
      "16",
      "--retries",
      "3",
      "--fragment-retries",
      "5",
      "--socket-timeout",
      "25",
      ...jsArgs,
      ...proxyArgs,
      "-o",
      outTemplate,
    ];

    if (params.mode === "audio") {
      args.push(
        "-f",
        params.formatId === "best" ? "bestaudio/best" : `${params.formatId}/bestaudio/best`,
      );
      if (canMerge) {
        const audioFmt =
          params.ext === "mp3" || params.ext === "m4a" || params.ext === "opus"
            ? params.ext
            : "mp3";
        args.push("-x", "--audio-format", audioFmt, "--audio-quality", "0");
      }
    } else {
      const selector =
        params.formatId === "best"
          ? canMerge
            ? "bestvideo+bestaudio/best"
            : "best"
          : `${params.formatId}/best`;
      args.push("-f", selector);
      if (canMerge && (params.ext === "mp4" || params.ext === "webm" || params.ext === "mkv")) {
        args.push("--merge-output-format", params.ext);
        if (params.ext === "mp4") {
          args.push("--postprocessor-args", "Merger+ffmpeg:-movflags +faststart");
        }
      }
    }

    onProgress({ stage: "downloading", percent: 0 });

    await withTempCookies(params.cookies, validated.hostname, (cookieArgs) => {
      const finalArgs = [...args, ...cookieArgs, "--", validated.toString()];
      return runYtDlpDownload(bin, finalArgs, DOWNLOAD_TIMEOUT_MS, onProgress, signal);
    });

    onProgress({ stage: "verifying", percent: 99 });

    const { filePath: resolvedOut, actualExt } = await pickProducedMediaFile(tmpDir, params.ext);
    const verifiedSize = await verifyMediaFile(resolvedOut, params.mode);
    const finalName = safeDownloadFilename(params.title, actualExt);

    return registerPreparedDiskFile(tmpDir, resolvedOut, finalName, actualExt, verifiedSize);
  } catch (err) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function registerPreparedDiskFile(
  tmpDir: string,
  filePath: string,
  filename: string,
  ext: AllowedExt,
  sizeBytes: number,
): Promise<PreparedDownloadMeta> {
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(tmpDir + path.sep)) {
    throw new Error("Invalid output file path.");
  }

  const token = crypto.randomBytes(24).toString("hex");
  const contentType = contentTypeForExt(ext);

  await saveTokenRecord({
    type: "file",
    token,
    tmpDir,
    filePath: resolved,
    filename,
    ext,
    sizeBytes,
    contentType,
    expiresAt: Date.now() + TOKEN_TTL_MS,
  });

  return {
    token,
    filename,
    sizeBytes,
    contentType,
    instant: false,
  };
}

/**
 * Starts a video download:
 * 1. If a server-issued `directToken` is provided and passes a fast live probe,
 *    returns `{ ready: true, download }` immediately for zero-wait streaming.
 * 2. Otherwise starts a background concurrent download/merge job and returns
 *    `{ ready: false, jobId }` immediately so the client can show live progress.
 */
export async function startDownload(params: {
  url: string;
  formatId?: string;
  ext?: string;
  title?: string;
  mode?: DownloadFormatKind;
  cookies?: string;
  directToken?: string;
}): Promise<StartDownloadResponse> {
  // Always validate the source URL up front even when directToken is provided.
  await assertPublicVideoUrl(params.url);

  const mode: DownloadFormatKind = params.mode === "audio" ? "audio" : "video";
  const formatId = assertSafeFormatId(params.formatId);
  const targetExt = normalizeAllowedExt(params.ext, mode === "audio" ? "mp3" : "mp4");

  if (params.directToken && SAFE_TOKEN_RE.test(params.directToken)) {
    const instant = await tryVerifyDirectToken(params.directToken, params.title);
    if (instant) {
      return { ready: true, download: instant };
    }
  }

  const jobId = crypto.randomBytes(16).toString("hex");
  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);

  await saveJobRecord({
    jobId,
    status: "running",
    stage: "starting",
    percent: 0,
    expiresAt: Date.now() + JOB_TTL_MS,
  });

  let lastWriteMs = 0;
  let lastStage: DownloadJobStage = "starting";

  const onProgress: ProgressCallback = (update) => {
    if (controller.signal.aborted) return;
    const now = Date.now();
    const stageChanged = update.stage !== lastStage;
    if (!stageChanged && now - lastWriteMs < 350) return;
    lastWriteMs = now;
    lastStage = update.stage;
    void saveJobRecord({
      jobId,
      status: "running",
      stage: update.stage,
      ...(update.percent !== undefined ? { percent: update.percent } : {}),
      ...(update.speed ? { speed: update.speed } : {}),
      ...(update.eta ? { eta: update.eta } : {}),
      expiresAt: Date.now() + JOB_TTL_MS,
    }).catch(() => {});
  };

  void (async () => {
    try {
      const prepared = await runPreparePipeline(
        {
          url: params.url,
          formatId,
          ext: targetExt,
          ...(params.title ? { title: params.title } : {}),
          mode,
          ...(params.cookies ? { cookies: params.cookies } : {}),
        },
        onProgress,
        controller.signal,
      );

      if (controller.signal.aborted) return;

      await saveJobRecord({
        jobId,
        status: "ready",
        stage: "ready",
        percent: 100,
        download: prepared,
        expiresAt: Date.now() + TOKEN_TTL_MS,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        await saveJobRecord({
          jobId,
          status: "cancelled",
          stage: "cancelled",
          expiresAt: Date.now() + 5 * 60_000,
        }).catch(() => {});
        return;
      }
      const message = err instanceof Error ? err.message : "Could not prepare video download.";
      await saveJobRecord({
        jobId,
        status: "error",
        stage: "error",
        error: message,
        expiresAt: Date.now() + 10 * 60_000,
      }).catch(() => {});
    } finally {
      activeJobControllers.delete(jobId);
    }
  })();

  return { ready: false, jobId };
}

/**
 * Stalker / Ministra MAC Portal protocol implementation.
 *
 * Wire format, endpoint discovery, MAG250 STB identity, handshake/get_profile
 * adoption, do_auth second-step login, auth-failure classification, channel
 * loading, and create_link command resolution aligned with 4gray/iptvnator.
 */

import { firstErrorMessage, truncate } from "./http";

export const STALKER_MAG_USER_AGENT =
  "Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG250";

export const STALKER_STREAM_USER_AGENT = "KSPlayer";

export const STALKER_STB_PROFILE_PARAMS: Readonly<Record<string, string>> = Object.freeze({
  ver: "ImageDescription: 0.2.18-r14-pub-250; ImageDate: Fri Jan 15 15:20:44 EET 2016; PORTAL version: 5.6.0; API Version: JS API version: 328; STB API version: 134; Player Engine version: 0x566",
  stb_type: "MAG250",
  hw_version: "1.7-BD-00",
  image_version: "218",
  client_type: "STB",
  num_banks: "2",
  video_out: "hdmi",
  hd: "1",
});

export const LEGACY_DEFAULT_STALKER_SERIAL = "BEDACD4569BAF";
const STALKER_CFDUID_LENGTH = 32;
const STALKER_SERIAL_CFDUID_SUFFIX = "e030245495acd6ebfc1";
const STALKER_DEVICE_ID2_SALT = "stalker";

const MAC_SEPARATORS = /[:\-.\s]/g;
const TWELVE_HEX_DIGITS = /^[0-9A-F]{12}$/;

export type StalkerIdentityInput = {
  serialNumber?: string;
  deviceId1?: string;
  deviceId2?: string;
  signature1?: string;
  signature2?: string;
  username?: string;
  password?: string;
};

export type StalkerNormalizedIdentity = {
  serialNumber?: string;
  deviceId1?: string;
  deviceId2?: string;
  signature1?: string;
  signature2?: string;
};

export type StalkerCredentials = {
  username?: string;
  password?: string;
};

export type StalkerSessionState = {
  endpoint: string;
  mac: string;
  isFullStalkerPortal: boolean;
  token: string;
  identity: StalkerNormalizedIdentity;
  credentials?: StalkerCredentials;
};

export type StalkerChannelRow = {
  id: string;
  name: string;
  url: string;
  cmd: string;
  group?: string;
  logo?: string;
  tvgId?: string;
  useHttpTmpLink?: boolean;
  useLoadBalancing?: boolean;
  requiresCreateLink?: boolean;
};

/**
 * Compact wire tuple for transferring large Stalker catalogs (40k+ channels)
 * well below Cloud Run's 32 MB HTTP/1.1 response limit:
 * [id, name, url, groupIdx (-1 = none), logo, tvgId, cmdOverride ("" when derived from url), flags]
 * flags bitmask: 1 = useHttpTmpLink, 2 = useLoadBalancing, 4 = requiresCreateLink, 8 = cmdHasFfmpegPrefix
 */
export type StalkerCompactRow = [
  id: string,
  name: string,
  url: string,
  groupIdx: number,
  logo: string,
  tvgId: string,
  cmdOverride: string,
  flags: number,
];

export function packStalkerChannels(channels: StalkerChannelRow[]): {
  groups: string[];
  compactChannels: StalkerCompactRow[];
} {
  const groups: string[] = [];
  const groupToIdx = new Map<string, number>();
  const compactChannels: StalkerCompactRow[] = new Array(channels.length);

  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i]!;
    let groupIdx = -1;
    if (ch.group) {
      const existing = groupToIdx.get(ch.group);
      if (existing !== undefined) {
        groupIdx = existing;
      } else {
        groupIdx = groups.length;
        groups.push(ch.group);
        groupToIdx.set(ch.group, groupIdx);
      }
    }

    let flags =
      (ch.useHttpTmpLink ? 1 : 0) | (ch.useLoadBalancing ? 2 : 0) | (ch.requiresCreateLink ? 4 : 0);

    let cmdOverride = "";
    if (ch.cmd === ch.url) {
      cmdOverride = "";
    } else if (ch.cmd === `ffmpeg ${ch.url}`) {
      cmdOverride = "";
      flags |= 8;
    } else {
      cmdOverride = ch.cmd;
    }

    compactChannels[i] = [
      ch.id,
      ch.name,
      ch.url,
      groupIdx,
      ch.logo ?? "",
      ch.tvgId ?? "",
      cmdOverride,
      flags,
    ];
  }

  return { groups, compactChannels };
}

export function unpackStalkerChannels(
  groups: string[],
  compactChannels: StalkerCompactRow[],
): StalkerChannelRow[] {
  const out: StalkerChannelRow[] = new Array(compactChannels.length);
  for (let i = 0; i < compactChannels.length; i++) {
    const row = compactChannels[i]!;
    const [id, name, url, groupIdx, logo, tvgId, cmdOverride, flags] = row;
    const group = groupIdx >= 0 ? groups[groupIdx] : undefined;
    const cmd = cmdOverride || ((flags & 8) !== 0 ? `ffmpeg ${url}` : url);
    out[i] = {
      id,
      name,
      url,
      cmd,
      ...(group ? { group } : {}),
      ...(logo ? { logo } : {}),
      ...(tvgId ? { tvgId } : {}),
      useHttpTmpLink: (flags & 1) !== 0,
      useLoadBalancing: (flags & 2) !== 0,
      requiresCreateLink: (flags & 4) !== 0,
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// MAC & Identity Helpers (safe for both client and server)
// ---------------------------------------------------------------------------

export function normalizeStalkerMacAddress(value: string | null | undefined): string | null {
  const digits = (value ?? "").replace(MAC_SEPARATORS, "").toUpperCase();
  if (!TWELVE_HEX_DIGITS.test(digits)) {
    return null;
  }
  return (digits.match(/.{2}/g) as string[]).join(":");
}

export function normalizeStalkerIdentityValue(
  value: string | undefined | null,
): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed : undefined;
}

export function normalizeStalkerSerialNumber(
  serialNumber: string | undefined | null,
): string | undefined {
  const trimmed = normalizeStalkerIdentityValue(serialNumber);
  if (!trimmed || trimmed.toUpperCase() === LEGACY_DEFAULT_STALKER_SERIAL) {
    return undefined;
  }
  return trimmed;
}

export function normalizeStalkerIdentity(
  identity: StalkerIdentityInput | undefined | null,
): StalkerNormalizedIdentity {
  const serialNumber = normalizeStalkerSerialNumber(identity?.serialNumber);
  const deviceId1 = normalizeStalkerIdentityValue(identity?.deviceId1);
  const deviceId2 = normalizeStalkerIdentityValue(identity?.deviceId2);
  const signature1 = normalizeStalkerIdentityValue(identity?.signature1);
  const signature2 = normalizeStalkerIdentityValue(identity?.signature2);
  return {
    ...(serialNumber ? { serialNumber } : {}),
    ...(deviceId1 ? { deviceId1 } : {}),
    ...(deviceId2 ? { deviceId2 } : {}),
    ...(signature1 ? { signature1 } : {}),
    ...(signature2 ? { signature2 } : {}),
  };
}

export function buildStalkerSerialCfduid(serialNumber: string): string {
  const serialPrefix = serialNumber.toLowerCase().replace(/[^a-f0-9]/g, "");
  return `${serialPrefix}${STALKER_SERIAL_CFDUID_SUFFIX}`
    .slice(0, STALKER_CFDUID_LENGTH)
    .padEnd(STALKER_CFDUID_LENGTH, "0");
}

export async function hashStalkerHexUpper(
  value: string,
  algorithm: "SHA-1" | "SHA-256",
): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = new Uint8Array(await crypto.subtle.digest(algorithm, data));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

export async function generateStalkerPrehash(macAddress: string): Promise<string> {
  return hashStalkerHexUpper(macAddress.toUpperCase(), "SHA-1");
}

/**
 * Explicit prefill helper (never called automatically at runtime): derives the
 * StbEmu / stalker-to-m3u SHA-256 device_id / device_id2 pair from a MAC.
 */
export async function deriveStalkerDeviceIdsFromMac(
  macAddress: string | null | undefined,
): Promise<{ deviceId1: string; deviceId2: string } | null> {
  const normalizedMac = normalizeStalkerMacAddress(macAddress);
  if (!normalizedMac) return null;
  const [deviceId1, deviceId2] = await Promise.all([
    hashStalkerHexUpper(normalizedMac, "SHA-256"),
    hashStalkerHexUpper(`${normalizedMac}${STALKER_DEVICE_ID2_SALT}`, "SHA-256"),
  ]);
  return { deviceId1, deviceId2 };
}

export function generateStalkerRandom(): string {
  const chars = "abcdef0123456789";
  let result = "";
  for (let i = 0; i < 40; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Wire-Format Headers, Cookies & URL Encoding
// ---------------------------------------------------------------------------

export function buildStalkerCookie(macAddress: string, serialNumber?: string): string {
  const effectiveSerial = normalizeStalkerSerialNumber(serialNumber);
  const parts = [`mac=${macAddress}`, "stb_lang=en_US@rg=dezzzz", "timezone=Europe/Berlin"];
  if (effectiveSerial) {
    parts.push(`__cfduid=${buildStalkerSerialCfduid(effectiveSerial)}`);
  }
  return parts.join("; ");
}

export function buildStalkerHeaders(
  macAddress: string,
  serialNumber?: string,
  token?: string,
): Record<string, string> {
  const effectiveSerial = normalizeStalkerSerialNumber(serialNumber);
  const headers: Record<string, string> = {
    Cookie: buildStalkerCookie(macAddress, effectiveSerial),
    "User-Agent": STALKER_MAG_USER_AGENT,
    "X-User-Agent": STALKER_MAG_USER_AGENT,
    Accept: "*/*",
    Connection: "keep-alive",
    "Accept-Language": "en-US,en;q=0.9",
  };
  if (effectiveSerial) headers["SN"] = effectiveSerial;
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

const SAFE_CMD_CHAR = /^[A-Za-z0-9\-_.~!*()/:?@$,+=[\]%]$/;
const utf8Encoder = new TextEncoder();

function percentEncodeChar(char: string): string {
  let encoded = "";
  for (const byte of utf8Encoder.encode(char)) {
    encoded += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return encoded;
}

/**
 * Minimal cmd encoder matching iptvnator's encodeStalkerCmdValue:
 * preserves already-encoded % sequences and URL syntax chars while escaping
 * spaces, &, #, ;, quotes, and non-ASCII bytes.
 */
export function encodeStalkerCmdValue(value: string): string {
  let encoded = "";
  for (const char of value) {
    encoded += SAFE_CMD_CHAR.test(char) ? char : percentEncodeChar(char);
  }
  return encoded;
}

export function buildStalkerRequestParams(
  params: Record<string, string | number | undefined>,
  serialNumber?: string,
): Record<string, string | number> {
  const effectiveSerial = normalizeStalkerSerialNumber(serialNumber);
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      out[key] = value;
    }
  }
  const isProfileRequest = out["type"] === "stb" && out["action"] === "get_profile";
  if (!isProfileRequest) {
    delete out["sn"];
    return out;
  }
  if (effectiveSerial) {
    out["sn"] = effectiveSerial;
  } else {
    delete out["sn"];
  }
  if (typeof out["metrics"] === "string") {
    try {
      const parsed = JSON.parse(out["metrics"]) as Record<string, unknown>;
      const next = { ...(parsed ?? {}) };
      if (effectiveSerial) next["sn"] = effectiveSerial;
      else delete next["sn"];
      out["metrics"] = JSON.stringify(next);
    } catch {
      // Keep original metrics payload when malformed.
    }
  }
  return out;
}

export function buildStalkerRequestUrl(
  endpoint: string,
  params: Record<string, string | number | undefined>,
  serialNumber?: string,
): string {
  const urlObject = new URL(endpoint);
  const requestParams = buildStalkerRequestParams(params, serialNumber);
  const queryParts: string[] = [];
  for (const [key, value] of Object.entries(requestParams)) {
    if (key === "cmd") {
      queryParts.push(`${key}=${encodeStalkerCmdValue(String(value))}`);
    } else {
      queryParts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
  }
  if (!requestParams["JsHttpRequest"]) {
    queryParts.push("JsHttpRequest=1-xml");
  }
  return `${urlObject.origin}${urlObject.pathname}?${queryParts.join("&")}`;
}

// ---------------------------------------------------------------------------
// Endpoint Discovery & Portal-Page Redirect Helpers
// ---------------------------------------------------------------------------

export function normalizeStalkerPortalUrl(raw: string): string {
  let value = (raw ?? "").trim();
  if (!value) throw new Error("Portal URL is required.");
  if (!/^https?:\/\//i.test(value)) value = "http://" + value;
  const parsed = new URL(value);
  parsed.search = "";
  parsed.hash = "";
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}`;
}

export function buildStalkerEndpointCandidates(rawUrl: string): string[] {
  const normalized = normalizeStalkerPortalUrl(rawUrl);
  const parsed = new URL(normalized);
  const path = parsed.pathname.replace(/\/+$/, "");

  const candidateFrom = (candidatePath: string): string => {
    const candidate = new URL(parsed.href);
    candidate.pathname = candidatePath.startsWith("/") ? candidatePath : `/${candidatePath}`;
    return candidate.href;
  };

  const candidates: string[] = [];
  if (/\.php$/i.test(path)) {
    candidates.push(candidateFrom(path));
  }

  const base = /\.php$/i.test(path)
    ? path
        .replace(/\/portal\.php$/i, "")
        .replace(/\/server\/load\.php$/i, "")
        .replace(/\/[^/]*\.php$/i, "")
    : path.replace(/\/c$/i, "");

  candidates.push(candidateFrom(`${base}/portal.php`));
  candidates.push(candidateFrom(`${base}/server/load.php`));

  if (!/\/stalker_portal(\/|$)/i.test(base)) {
    candidates.push(candidateFrom(`${base}/stalker_portal/server/load.php`));
  }

  return [...new Set(candidates)];
}

const PORTAL_PAGE_PATH = /\/c(?:\/(?:index\.html?)?)?$/i;
const HTML_PAGE_START = /^(?:<!doctype\s+html\b|<(?:html|head|body|title|meta|script)[\s/>])/i;

function startsWithHtml(body: string): boolean {
  let content = body.replace(/^\s+/, "");
  while (content.startsWith("<!--")) {
    const end = content.indexOf("-->", 4);
    if (end === -1) return false;
    content = content.slice(end + 3).replace(/^\s+/, "");
  }
  return HTML_PAGE_START.test(content);
}

export function buildStalkerPortalPageCandidates(
  body: string,
  finalUrl: string | undefined,
): string[] {
  if (!finalUrl || !startsWithHtml(body)) return [];
  let parsed: URL;
  try {
    parsed = new URL(finalUrl);
  } catch {
    return [];
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !PORTAL_PAGE_PATH.test(parsed.pathname)
  ) {
    return [];
  }
  const pageDir = parsed.pathname.replace(/\/index\.html?$/i, "").replace(/\/+$/, "");
  if (!/\/c$/i.test(pageDir)) return [];
  const pageUrl = `${parsed.origin}${pageDir}`;
  const sibling = new URL(pageUrl);
  sibling.pathname = pageDir.replace(/\/c$/i, "/server/load.php");
  return [...new Set([sibling.href, ...buildStalkerEndpointCandidates(pageUrl)])];
}

// ---------------------------------------------------------------------------
// Auth-Failure & Portal Error Classification
// ---------------------------------------------------------------------------

const AUTH_FAILURE_BODY_PATTERNS: ReadonlyArray<RegExp> = [
  /^authorization\s+failed[.!]*(?:\s+\d+)?$/i,
  /^access\s+denied[.!]*$/i,
  /^unauthorized\s+request[.!]*$/i,
];

const JSON_AUTH_FAILURE_PATTERNS: ReadonlyArray<RegExp> = [
  /authorization\s+failed/i,
  /access\s+denied/i,
  /unauthorized\s+request/i,
  /auth\s+failed/i,
  /invalid\s+token/i,
  /\bunauthorized\b/i,
  /authorization/i,
];

const DEVICE_CONFLICT_PATTERNS: ReadonlyArray<RegExp> = [
  /device\s*conflict/i,
  /device[\s_-]?id[^.!?]{0,40}?(mismatch|conflict|does\s+not\s+match|not\s+match)/i,
];

export function isStalkerAuthFailureBody(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const body = value.trim();
  if (!body || body.length > 64) return false;
  return AUTH_FAILURE_BODY_PATTERNS.some((re) => re.test(body));
}

function isStalkerJsonAuthFailurePhrase(value: string): boolean {
  const phrase = value.trim();
  if (!phrase || phrase.length > 200) return false;
  return JSON_AUTH_FAILURE_PATTERNS.some((re) => re.test(phrase));
}

export function isStalkerAuthFailureResponse(response: unknown): boolean {
  if (isStalkerAuthFailureBody(response)) return true;
  if (!response || typeof response !== "object" || !("js" in response)) return false;
  const js = (response as { js?: unknown }).js;
  if (typeof js === "string") return isStalkerJsonAuthFailurePhrase(js);
  if (!js || typeof js !== "object") return false;
  const { error, msg } = js as { error?: unknown; msg?: unknown };
  return [error, msg].some((v) => typeof v === "string" && isStalkerJsonAuthFailurePhrase(v));
}

export function stripStalkerPortalMarkup(text: string): string {
  return text
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function combineStalkerPortalMessages(msg: unknown, blockMsg: unknown): string | undefined {
  const parts = [typeof msg === "string" ? msg : "", typeof blockMsg === "string" ? blockMsg : ""]
    .map(stripStalkerPortalMarkup)
    .filter((p) => p.length > 0);
  const unique = parts.filter((part, idx) => parts.indexOf(part) === idx);
  return unique.length > 0 ? unique.join(" — ") : undefined;
}

export function isStalkerDeviceConflictMessage(portalText: string | undefined): boolean {
  if (!portalText) return false;
  return DEVICE_CONFLICT_PATTERNS.some((re) => re.test(portalText));
}

export type StalkerPortalErrorKind =
  "login-required" | "login-rejected" | "device-conflict" | "blocked" | "auth-failed";

export class StalkerPortalError extends Error {
  constructor(
    readonly kind: StalkerPortalErrorKind,
    readonly portalText?: string,
  ) {
    const base =
      kind === "login-required"
        ? "This Stalker portal requires a username and password in addition to the MAC address"
        : kind === "login-rejected"
          ? "Portal rejected the login username or password"
          : kind === "device-conflict"
            ? "MAC address is bound to a different Device ID on this portal (try matching Device ID 1 & 2, or deriving them from the MAC)"
            : kind === "blocked"
              ? "Portal refused this MAC address (account disabled, expired, or unknown)"
              : "Portal rejected authorization for this MAC address";
    super(portalText ? `${base}: ${portalText}` : base);
    this.name = "StalkerPortalError";
  }
}

export type StalkerProbeClassification = "data" | "auth-required" | "not-a-portal";

export function classifyStalkerProbeResponse(
  status: number,
  body: string,
  parsed: unknown,
): StalkerProbeClassification {
  if (status === 401 || status === 403) return "auth-required";
  const trimmed = body.trim();
  if (!trimmed) return "not-a-portal";
  if (isStalkerAuthFailureBody(trimmed)) return "auth-required";
  if (parsed !== undefined) {
    if (isStalkerAuthFailureResponse(parsed)) return "auth-required";
    if (parsed && typeof parsed === "object") {
      const js = (parsed as { js?: unknown }).js;
      if (Array.isArray(js)) return "data";
      if (js && typeof js === "object") {
        const obj = js as { data?: unknown; error?: unknown };
        if (Array.isArray(obj.data) && obj.error === undefined) return "data";
      }
    }
  }
  return "not-a-portal";
}

// ---------------------------------------------------------------------------
// Playback Command & Link Resolution Helpers (matching iptvnator)
// ---------------------------------------------------------------------------

const HTTP_SCHEME = /^https?:\/\//i;
const HTTP_URL_WITH_AUTHORITY = /^https?:\/\/[^/]/i;
const PORTAL_LOCAL_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "0.0.0.0",
  "::",
  "::1",
]);
const IPV4_LOOPBACK = /^127\./;

export function hasHttpScheme(value: string): boolean {
  return HTTP_SCHEME.test(value);
}

export function isPlayableHttpUrl(value: string): boolean {
  return HTTP_URL_WITH_AUTHORITY.test(value);
}

export function isPortalLocalHostname(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  return (
    PORTAL_LOCAL_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    IPV4_LOOPBACK.test(host) ||
    host.startsWith("::ffff:127.") ||
    host === "::ffff:0.0.0.0"
  );
}

export function isStalkerPortalFlagEnabled(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return false;
  return normalized !== "0" && normalized !== "false";
}

export function normalizeStalkerPlaybackCommand(value: string | undefined | null): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  const splitAt = trimmed.indexOf(" ");
  if (splitAt > 0) {
    const candidate = trimmed.slice(splitAt + 1).trim();
    if (hasHttpScheme(candidate) || candidate.startsWith("/") || candidate.startsWith("?")) {
      return candidate;
    }
  }
  return trimmed;
}

export function resolveStalkerPlaybackUrl(
  portalUrl: string,
  originalCmd: string,
  responseCmd: string,
): string {
  const url = normalizeStalkerPlaybackCommand(responseCmd);
  if (!url) return "";
  if (hasHttpScheme(url)) return url;
  try {
    const portalUrlObj = new URL(portalUrl);
    const endpointPath = portalUrlObj.pathname;
    let basePath = "";
    const apiSuffix = /\/(?:portal\.php|server\/load\.php|[^/]*\.php)$/i;
    if (apiSuffix.test(endpointPath)) {
      basePath = endpointPath.replace(apiSuffix, "");
    } else {
      const pathParts = endpointPath.split("/");
      for (let i = 0; i < pathParts.length; i++) {
        if (
          pathParts[i] === "stalker_portal" ||
          pathParts[i] === "c" ||
          pathParts[i] === "portal"
        ) {
          basePath = "/" + pathParts.slice(1, i + 1).join("/");
          break;
        }
      }
    }
    if (url.startsWith("?")) {
      const normalizedCmd = normalizeStalkerPlaybackCommand(originalCmd);
      if (hasHttpScheme(normalizedCmd)) return `${normalizedCmd}${url}`;
      return `${portalUrlObj.origin}${basePath}${normalizedCmd}${url}`;
    }
    if (url.startsWith("/")) {
      return `${portalUrlObj.origin}${basePath}${url}`;
    }
  } catch {
    return url;
  }
  return url;
}

export function resolveStalkerStaticPlaybackUrl(
  source: { use_http_tmp_link?: unknown; use_load_balancing?: unknown } | null | undefined,
  cmd: string,
): string | null {
  const hasFlagEvidence = source?.use_http_tmp_link != null || source?.use_load_balancing != null;
  if (
    !hasFlagEvidence ||
    isStalkerPortalFlagEnabled(source?.use_http_tmp_link) ||
    isStalkerPortalFlagEnabled(source?.use_load_balancing)
  ) {
    return null;
  }
  const url = normalizeStalkerPlaybackCommand(cmd);
  if (!isPlayableHttpUrl(url)) return null;
  try {
    if (isPortalLocalHostname(new URL(url).hostname)) return null;
  } catch {
    return null;
  }
  return url;
}

export function isStalkerStreamCredentialSafe(portalUrl: string, streamUrl: string): boolean {
  try {
    const portal = new URL(portalUrl);
    const stream = new URL(streamUrl);
    if (portal.hostname.toLowerCase() !== stream.hostname.toLowerCase()) return false;
    if (portal.protocol === "https:" && stream.protocol === "http:") return false;
    return true;
  } catch {
    return false;
  }
}

export function shouldResolveMovieFileId(
  item: { has_files?: unknown } | null | undefined,
  cmd: string,
): boolean {
  return (
    item?.has_files !== undefined &&
    !cmd.includes("://") &&
    cmd.includes("/media/") &&
    !cmd.includes("/media/file_")
  );
}

export function resolveStalkerArtwork(base: string, ...candidates: unknown[]): string | undefined {
  for (const value of candidates) {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw || /^(null|undefined)$/i.test(raw)) continue;
    try {
      if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:/i.test(raw)) continue;
      let resolved: string;
      if (/^https?:\/\//i.test(raw)) {
        resolved = raw;
      } else if (raw.startsWith("//")) {
        resolved = `${new URL(base).protocol}${raw}`;
      } else {
        const origin = new URL(base).origin;
        resolved = `${origin}${raw.startsWith("/") ? raw : `/${raw}`}`;
      }
      const url = new URL(resolved);
      if (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password
      ) {
        return url.href;
      }
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Server-Side HTTP Transport & Full Stalker Session Operations
// ---------------------------------------------------------------------------

function assertPublicHttpUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("That is not a valid URL.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("Only http and https links are supported.");
  }
  const host = u.hostname.toLowerCase();
  const blocked =
    host === "localhost" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host === "[::1]" ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (blocked) throw new Error("Private and local network addresses are not allowed.");
  return u;
}

async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function isFatalNetworkError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (code === "ECONNREFUSED" || code === "ENOTFOUND") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export type StalkerHttpResult = {
  status: number;
  ok: boolean;
  body: string;
  finalUrl: string;
  json?: unknown;
};

export async function stalkerApiRequest(
  endpoint: string,
  mac: string,
  identity: StalkerNormalizedIdentity,
  token: string,
  params: Record<string, string | number | undefined>,
  timeoutMs = 15_000,
): Promise<StalkerHttpResult> {
  const url = buildStalkerRequestUrl(endpoint, params, identity.serialNumber);
  const target = assertPublicHttpUrl(url);
  const headers = buildStalkerHeaders(mac, identity.serialNumber, token);

  const res = await withTimeout(timeoutMs, (signal) =>
    fetch(target.toString(), {
      method: "GET",
      headers,
      redirect: "follow",
      signal,
    }),
  );
  const body = await res.text();
  const trimmed = body.trim();
  let json: unknown;
  if (trimmed) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = undefined;
    }
  }
  return {
    status: res.status,
    ok: res.ok,
    body,
    finalUrl: res.url || target.toString(),
    ...(json !== undefined ? { json } : {}),
  };
}

function unwrapStalkerRows(parsed: unknown): Record<string, unknown>[] {
  if (!parsed || typeof parsed !== "object") return [];
  const js = (parsed as { js?: unknown }).js;
  const raw = js && typeof js === "object" && "data" in js ? (js as { data?: unknown }).data : js;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
}

function assertNotStalkerAuthFailure(res: StalkerHttpResult): void {
  if (res.status === 401 || res.status === 403) {
    throw new StalkerPortalError("auth-failed", `HTTP ${res.status}`);
  }
  if (isStalkerAuthFailureBody(res.body)) {
    throw new StalkerPortalError("auth-failed", res.body.trim());
  }
  if (res.json !== undefined && isStalkerAuthFailureResponse(res.json)) {
    const detail = firstErrorMessage(res.json) ?? undefined;
    throw new StalkerPortalError("auth-failed", detail);
  }
}

export async function authenticateStalkerEndpoint(
  endpoint: string,
  mac: string,
  identity: StalkerNormalizedIdentity,
  credentials?: StalkerCredentials,
  storedToken?: string,
): Promise<{ token: string; profile?: Record<string, unknown> }> {
  const prehash = await generateStalkerPrehash(mac);

  // 1. Handshake
  const hsRes = await stalkerApiRequest(endpoint, mac, identity, "", {
    type: "stb",
    action: "handshake",
    token: storedToken ?? "",
    prehash,
    JsHttpRequest: "1-xml",
  });
  assertNotStalkerAuthFailure(hsRes);

  const hsJs = (
    hsRes.json as { js?: { token?: string; random?: string; not_valid?: unknown } } | undefined
  )?.js;
  const token = typeof hsJs?.token === "string" && hsJs.token.trim() ? hsJs.token.trim() : "";
  if (!token) {
    const detail =
      firstErrorMessage(hsRes.json) ??
      (hsRes.body.trim() ? truncate(hsRes.body.trim(), 200) : undefined);
    throw new Error(
      detail
        ? `Stalker handshake failed: ${detail}`
        : "Stalker handshake did not return a token — verify the portal URL and MAC address.",
    );
  }

  const random =
    typeof hsJs?.random === "string" && hsJs.random.trim()
      ? hsJs.random.trim()
      : generateStalkerRandom();
  const notValid = Number(hsJs?.not_valid ?? 0) === 1;

  // 2. get_profile (adopts the token for the MAC on the portal!)
  const fetchProfile = async (authSecondStep: boolean) => {
    const metrics: Record<string, string> = {
      mac,
      model: "MAG250",
      type: "STB",
      random,
      ...(identity.serialNumber ? { sn: identity.serialNumber } : {}),
    };
    const res = await stalkerApiRequest(endpoint, mac, identity, token, {
      type: "stb",
      action: "get_profile",
      ...STALKER_STB_PROFILE_PARAMS,
      not_valid_token: notValid ? "1" : "0",
      auth_second_step: authSecondStep ? "1" : "0",
      metrics: JSON.stringify(metrics),
      ...(identity.serialNumber ? { sn: identity.serialNumber } : {}),
      ...(identity.deviceId1 ? { device_id: identity.deviceId1 } : {}),
      ...(identity.deviceId2 ? { device_id2: identity.deviceId2 } : {}),
      ...(identity.signature1 ? { signature: identity.signature1 } : {}),
      ...(identity.signature2 ? { signature2: identity.signature2 } : {}),
      prehash,
      JsHttpRequest: "1-xml",
    });
    assertNotStalkerAuthFailure(res);
    return res;
  };

  let profileRes = await fetchProfile(false);
  let js = (profileRes.json as { js?: Record<string, unknown> } | undefined)?.js;

  // 3. Handle status: 2 (portal requires do_auth login/password)
  if (toFiniteNumber(js?.["status"]) === 2) {
    const portalMsg = combineStalkerPortalMessages(js?.["msg"], js?.["block_msg"]);
    const username = credentials?.username?.trim() ?? "";
    const password = credentials?.password ?? "";
    if (!username || !password) {
      throw new StalkerPortalError("login-required", portalMsg);
    }

    const authRes = await stalkerApiRequest(endpoint, mac, identity, token, {
      type: "stb",
      action: "do_auth",
      login: username,
      password,
      ...(identity.deviceId1 ? { device_id: identity.deviceId1 } : {}),
      ...(identity.deviceId2 ? { device_id2: identity.deviceId2 } : {}),
      JsHttpRequest: "1-xml",
    });
    assertNotStalkerAuthFailure(authRes);
    const authJs = (authRes.json as { js?: unknown } | undefined)?.js;
    if (!authJs) {
      throw new StalkerPortalError("login-rejected", portalMsg);
    }

    profileRes = await fetchProfile(true);
    js = (profileRes.json as { js?: Record<string, unknown> } | undefined)?.js;
    if (toFiniteNumber(js?.["status"]) === 2) {
      throw new StalkerPortalError(
        "login-rejected",
        combineStalkerPortalMessages(js?.["msg"], js?.["block_msg"]),
      );
    }
  }

  const portalText = combineStalkerPortalMessages(js?.["msg"], js?.["block_msg"]);
  const statusNum = toFiniteNumber(js?.["status"]);
  const explicitlyBlocked = isStalkerPortalFlagEnabled(js?.["blocked"]);

  if (portalText || explicitlyBlocked) {
    throw new StalkerPortalError(
      isStalkerDeviceConflictMessage(portalText) ? "device-conflict" : "blocked",
      portalText,
    );
  }

  if (statusNum === 1) {
    // Stock Stalker uses status=1 for blocked/disabled accounts, whereas many
    // Xtream-UI / Ministra reseller panels return status=1 with blocked="0"
    // and no message for active MACs. Verify against get_genres before rejecting.
    let tokenWorks = false;
    try {
      const verify = await stalkerApiRequest(
        endpoint,
        mac,
        identity,
        token,
        { type: "itv", action: "get_genres", JsHttpRequest: "1-xml" },
        10_000,
      );
      if (classifyStalkerProbeResponse(verify.status, verify.body, verify.json) === "data") {
        tokenWorks = true;
      }
    } catch {
      tokenWorks = false;
    }
    if (!tokenWorks) {
      throw new StalkerPortalError("blocked", portalText);
    }
  }

  return { token, ...(js ? { profile: js } : {}) };
}

/**
 * Discovers the active Stalker portal API endpoint (portal.php, server/load.php,
 * stalker_portal/server/load.php, or redirected /c/ sibling) and authenticates
 * if the endpoint enforces Bearer token auth.
 */
export async function discoverAndAuthenticateStalker(
  rawServer: string,
  rawMac: string,
  identityInput?: StalkerIdentityInput,
): Promise<StalkerSessionState> {
  const mac = normalizeStalkerMacAddress(rawMac);
  if (!mac) {
    throw new Error("Enter a valid MAC address (e.g. 00:1A:79:XX:XX:XX).");
  }
  const normalizedServer = normalizeStalkerPortalUrl(rawServer);
  assertPublicHttpUrl(normalizedServer);
  const identity = normalizeStalkerIdentity(identityInput);
  const credentials: StalkerCredentials | undefined =
    identityInput?.username?.trim() || identityInput?.password
      ? {
          ...(identityInput.username?.trim() ? { username: identityInput.username.trim() } : {}),
          ...(identityInput.password ? { password: identityInput.password } : {}),
        }
      : undefined;

  const queue = buildStalkerEndpointCandidates(normalizedServer);
  const seen = new Set(queue);
  const probed: string[] = [];
  let lastAuthError: Error | null = null;
  let lastSoftCandidate: string | null = null;

  for (let i = 0; i < queue.length; i++) {
    const endpoint = queue[i]!;
    probed.push(endpoint);
    try {
      const probe = await stalkerApiRequest(
        endpoint,
        mac,
        identity,
        "",
        { type: "itv", action: "get_genres", JsHttpRequest: "1-xml" },
        12_000,
      );

      // Follow redirect to HTML portal page (.../c/) just like iptvnator.
      const redirectedCandidates = buildStalkerPortalPageCandidates(probe.body, probe.finalUrl);
      for (const rc of redirectedCandidates) {
        if (!seen.has(rc)) {
          seen.add(rc);
          queue.push(rc);
        }
      }

      const kind = classifyStalkerProbeResponse(probe.status, probe.body, probe.json);
      if (kind === "data") {
        return {
          endpoint,
          mac,
          isFullStalkerPortal: false,
          token: "",
          identity,
          ...(credentials ? { credentials } : {}),
        };
      }

      if (kind === "auth-required") {
        try {
          const auth = await authenticateStalkerEndpoint(endpoint, mac, identity, credentials);
          return {
            endpoint,
            mac,
            isFullStalkerPortal: true,
            token: auth.token,
            identity,
            ...(credentials ? { credentials } : {}),
          };
        } catch (err) {
          lastAuthError = err instanceof Error ? err : new Error(String(err));
          continue;
        }
      }

      // Some non-standard reseller panels return HTTP 200 `{js: false}` or `{js: {}}`
      // on unauthenticated get_genres instead of "Authorization failed.". Remember
      // the first JSON-speaking candidate as a handshake fallback.
      if (
        !lastSoftCandidate &&
        probe.ok &&
        probe.json &&
        typeof probe.json === "object" &&
        "js" in probe.json
      ) {
        lastSoftCandidate = endpoint;
      }
    } catch (error) {
      if (isFatalNetworkError(error)) {
        const detail =
          firstErrorMessage(error) ?? (error instanceof Error ? error.message : String(error));
        throw new Error(`Could not reach ${normalizedServer} — ${detail}`);
      }
    }
  }

  // Fallback: if a candidate returned a `{js: ...}` JSON envelope on probe, try handshake directly.
  if (lastSoftCandidate && !lastAuthError) {
    try {
      const auth = await authenticateStalkerEndpoint(lastSoftCandidate, mac, identity, credentials);
      return {
        endpoint: lastSoftCandidate,
        mac,
        isFullStalkerPortal: true,
        token: auth.token,
        identity,
        ...(credentials ? { credentials } : {}),
      };
    } catch (err) {
      lastAuthError = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (lastAuthError) {
    throw lastAuthError;
  }

  throw new Error(
    `No Stalker portal answered at ${normalizedServer}. Probed: ${probed.join(", ")}`,
  );
}

/**
 * Executes a Stalker API request using an existing session, automatically
 * upgrading / re-authenticating once if the server reports an auth failure.
 */
export async function stalkerSessionRequest(
  session: StalkerSessionState,
  params: Record<string, string | number | undefined>,
  timeoutMs = 15_000,
): Promise<StalkerHttpResult> {
  const res = await stalkerApiRequest(
    session.endpoint,
    session.mac,
    session.identity,
    session.isFullStalkerPortal ? session.token : "",
    params,
    timeoutMs,
  );

  const authFailed =
    res.status === 401 ||
    res.status === 403 ||
    isStalkerAuthFailureBody(res.body) ||
    (res.json !== undefined && isStalkerAuthFailureResponse(res.json));

  if (!authFailed) return res;

  // Lazy repair / token refresh — matches iptvnator StalkerSession.request()
  const auth = await authenticateStalkerEndpoint(
    session.endpoint,
    session.mac,
    session.identity,
    session.credentials,
  );
  session.isFullStalkerPortal = true;
  session.token = auth.token;

  const retried = await stalkerApiRequest(
    session.endpoint,
    session.mac,
    session.identity,
    session.token,
    params,
    timeoutMs,
  );
  assertNotStalkerAuthFailure(retried);
  return retried;
}

export async function pingStalkerWatchdog(session: StalkerSessionState): Promise<void> {
  if (!session.isFullStalkerPortal) return;
  try {
    await stalkerSessionRequest(
      session,
      {
        type: "watchdog",
        action: "get_events",
        event_active_id: "0",
        cur_play_type: "0",
        init: "1",
      },
      8_000,
    );
  } catch {
    // Compatible portals may not implement watchdog; playback remains authoritative.
  }
}

export async function fetchStalkerCategories(
  session: StalkerSessionState,
  type: "itv" | "vod" | "series",
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const action = type === "itv" ? "get_genres" : "get_categories";
  try {
    const res = await stalkerSessionRequest(session, { type, action });
    for (const row of unwrapStalkerRows(res.json)) {
      const id = row["id"] != null ? String(row["id"]).trim() : "";
      const title =
        (typeof row["title"] === "string" && row["title"].trim()) ||
        (typeof row["name"] === "string" && row["name"].trim()) ||
        "";
      if (id && title && id !== "*") {
        map.set(id, title);
      }
    }
  } catch {
    // Categories are optional
  }
  return map;
}

function extractRawCmd(row: Record<string, unknown>): string {
  if (typeof row["cmd"] === "string" && row["cmd"].trim()) {
    return row["cmd"].trim();
  }
  const cmds = row["cmds"];
  if (Array.isArray(cmds)) {
    for (const entry of cmds) {
      if (typeof entry === "string" && entry.trim()) return entry.trim();
      if (entry && typeof entry === "object") {
        const u =
          (entry as { url?: unknown; cmd?: unknown }).url ?? (entry as { cmd?: unknown }).cmd;
        if (typeof u === "string" && u.trim()) return u.trim();
      }
    }
  }
  return "";
}

function firstNonBlankId(...values: unknown[]): string {
  for (const v of values) {
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return "";
}

/**
 * Loads live TV channels from a Stalker session:
 * 1) Tries `get_all_channels` (single fast call, matching iptvnator)
 * 2) Falls back to paginated `get_ordered_list` with deduplication
 */
export async function fetchStalkerItvChannels(
  session: StalkerSessionState,
  categoryMap: Map<string, string>,
): Promise<StalkerChannelRow[]> {
  let rawRows: Record<string, unknown>[] = [];

  // 1. Try get_all_channels first (returns full catalog in one request on most portals)
  try {
    const allRes = await stalkerSessionRequest(
      session,
      { type: "itv", action: "get_all_channels" },
      60_000,
    );
    const data = unwrapStalkerRows(allRes.json);
    if (data.length > 0) {
      rawRows = data;
    }
  } catch (err) {
    if (err instanceof StalkerPortalError) throw err;
    // Fall back to ordered page crawl
  }

  // 2. Fallback: paginated get_ordered_list (matching iptvnator crawlOrderedPages)
  if (rawRows.length === 0) {
    const MAX_CHANNELS = 50_000;
    const MAX_PAGES = 2_000;
    const CONCURRENCY = 6;

    const firstRes = await stalkerSessionRequest(session, {
      type: "itv",
      action: "get_ordered_list",
      category: "*",
      genre: "*",
      sortby: "number",
      p: 1,
    });
    const firstJs = (firstRes.json as { js?: Record<string, unknown> } | undefined)?.js;
    const firstPage = unwrapStalkerRows(firstRes.json);

    if (firstPage.length > 0) {
      const totalItems = Math.min(
        toFiniteNumber(firstJs?.["total_items"]) ?? firstPage.length,
        MAX_CHANNELS,
      );
      const pageSize = toFiniteNumber(firstJs?.["max_page_items"]) ?? firstPage.length;
      const totalPages = Math.min(
        MAX_PAGES,
        Math.max(1, Math.ceil(totalItems / Math.max(1, pageSize))),
      );

      const seen = new Set<string>();
      const collect = (page: Record<string, unknown>[]): number => {
        let added = 0;
        for (const item of page) {
          const id = firstNonBlankId(item["id"], item["stream_id"], extractRawCmd(item));
          if (!id || seen.has(id)) continue;
          seen.add(id);
          rawRows.push(item);
          added++;
        }
        return added;
      };

      collect(firstPage);

      for (let page = 2; page <= totalPages && rawRows.length < totalItems; page += CONCURRENCY) {
        const batch: number[] = [];
        for (let p = page; p < page + CONCURRENCY && p <= totalPages; p++) {
          batch.push(p);
        }
        const results = await Promise.all(
          batch.map((p) =>
            stalkerSessionRequest(session, {
              type: "itv",
              action: "get_ordered_list",
              category: "*",
              genre: "*",
              sortby: "number",
              p,
            }).catch(() => null),
          ),
        );
        let batchAdded = 0;
        let succeededPages = 0;
        for (const res of results) {
          if (!res) continue;
          succeededPages++;
          const pageItems = unwrapStalkerRows(res.json);
          batchAdded += collect(pageItems);
        }
        if (succeededPages > 0 && batchAdded === 0) break;
      }
    }
  }

  const channels: StalkerChannelRow[] = [];
  const seenIds = new Set<string>();

  for (const row of rawRows) {
    const uniqueKey = firstNonBlankId(row["id"], row["stream_id"]);
    if (uniqueKey && seenIds.has(uniqueKey)) continue;
    if (uniqueKey) seenIds.add(uniqueKey);
    const id = uniqueKey || firstNonBlankId(row["number"]);

    const cmd = extractRawCmd(row);
    if (!cmd) continue;

    const staticUrl = resolveStalkerStaticPlaybackUrl(
      {
        use_http_tmp_link: row["use_http_tmp_link"],
        use_load_balancing: row["use_load_balancing"],
      },
      cmd,
    );
    const displayUrl = staticUrl ?? resolveStalkerPlaybackUrl(session.endpoint, cmd, cmd);
    if (!displayUrl) continue;

    const genreId = row["tv_genre_id"] != null ? String(row["tv_genre_id"]).trim() : "";
    const group = genreId ? categoryMap.get(genreId) : undefined;
    const logo = resolveStalkerArtwork(
      session.endpoint,
      row["logo"],
      row["tvg_logo"],
      row["screenshot_uri"],
    );
    const name =
      (typeof row["name"] === "string" && row["name"].trim()) ||
      (typeof row["o_name"] === "string" && row["o_name"].trim()) ||
      `Channel ${row["number"] ?? id ?? "?"}`;
    const tvgId =
      (typeof row["xmltv_id"] === "string" && row["xmltv_id"].trim()) ||
      (typeof row["tvg_id"] === "string" && row["tvg_id"].trim()) ||
      id;

    channels.push({
      id: id || displayUrl,
      name,
      url: displayUrl,
      cmd,
      ...(group ? { group } : {}),
      ...(logo ? { logo } : {}),
      ...(tvgId ? { tvgId } : {}),
      useHttpTmpLink: isStalkerPortalFlagEnabled(row["use_http_tmp_link"]),
      useLoadBalancing: isStalkerPortalFlagEnabled(row["use_load_balancing"]),
      requiresCreateLink: staticUrl === null,
    });
  }

  return channels;
}

export async function fetchStalkerPagedList(
  session: StalkerSessionState,
  type: "vod" | "series",
  extraParams: Record<string, string | number | undefined> = {},
  maxPages = 8,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (let p = 1; p <= maxPages; p++) {
    let res: StalkerHttpResult;
    try {
      res = await stalkerSessionRequest(session, {
        type,
        action: "get_ordered_list",
        category: "*",
        genre: "*",
        sortby: "added",
        ...extraParams,
        p,
      });
    } catch {
      break;
    }
    const page = unwrapStalkerRows(res.json);
    if (page.length === 0) break;
    let added = 0;
    for (const row of page) {
      const id = firstNonBlankId(row["id"], row["movie_id"], row["video_id"], row["cmd"]);
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      out.push(row);
      added++;
    }
    if (added === 0) break;
    const js = (res.json as { js?: Record<string, unknown> } | undefined)?.js;
    const total = toFiniteNumber(js?.["total_items"]);
    if (total !== undefined && out.length >= total) break;
    const maxPageItems = toFiniteNumber(js?.["max_page_items"]);
    if (maxPageItems !== undefined && page.length < maxPageItems) break;
  }
  return out;
}

/**
 * Calls Stalker `create_link` (preceded by optional watchdog init for live TV)
 * to resolve a channel, movie, or episode cmd into a playable HTTP stream URL.
 */
export async function resolveStalkerPlayableUrl(
  session: StalkerSessionState,
  options: {
    type: "itv" | "vod" | "series";
    cmd: string;
    movieId?: string;
    hasFiles?: boolean;
    seriesEpisode?: number;
  },
): Promise<{ url: string; token: string; requiresHeaders: boolean }> {
  let cmd = options.cmd.trim();
  if (!cmd) throw new Error("No playback command available for this item.");

  // VOD movies with has_files need their file ID resolved before create_link.
  if (
    options.type === "vod" &&
    options.movieId &&
    shouldResolveMovieFileId({ has_files: options.hasFiles ? 1 : undefined }, cmd)
  ) {
    const filesRes = await stalkerSessionRequest(session, {
      type: "vod",
      action: "get_ordered_list",
      movie_id: options.movieId,
      p: 1,
    });
    const files = unwrapStalkerRows(filesRes.json);
    const fileId = files[0]?.["id"];
    if (fileId != null && String(fileId).trim()) {
      cmd = `/media/file_${String(fileId).trim()}.mpg`;
    }
  }

  if (options.type === "itv") {
    await pingStalkerWatchdog(session);
  }

  const res = await stalkerSessionRequest(session, {
    type: options.seriesEpisode != null ? "vod" : options.type,
    action: "create_link",
    cmd,
    disable_ad: "0",
    download: "0",
    ...(options.seriesEpisode != null ? { series: options.seriesEpisode } : {}),
  });

  const js = (res.json as { js?: { cmd?: unknown; error?: unknown } } | undefined)?.js;
  const responseCmd = typeof js?.cmd === "string" ? js.cmd : "";
  const url = resolveStalkerPlaybackUrl(session.endpoint, cmd, responseCmd);

  if (!url || !isPlayableHttpUrl(url)) {
    const detail = firstErrorMessage(res.json);
    throw new Error(
      detail
        ? `Portal could not create a playable stream link — ${detail}`
        : "Portal did not return a playable HTTP stream URL.",
    );
  }

  return {
    url,
    token: session.token,
    requiresHeaders: isStalkerStreamCredentialSafe(session.endpoint, url),
  };
}

/**
 * Lightweight channel-count check used by Auto Detect validation so checking a
 * MAC credential finishes in ~1 second without transferring 40k+ channel rows.
 */
export async function probeStalkerChannelCount(session: StalkerSessionState): Promise<number> {
  try {
    const res = await stalkerSessionRequest(
      session,
      {
        type: "itv",
        action: "get_ordered_list",
        category: "*",
        genre: "*",
        sortby: "number",
        p: 1,
      },
      12_000,
    );
    const js = (res.json as { js?: Record<string, unknown> } | undefined)?.js;
    const total = toFiniteNumber(js?.["total_items"]);
    if (total !== undefined && total > 0) return total;
    const rows = unwrapStalkerRows(res.json);
    if (rows.length > 0) return rows.length;
  } catch (err) {
    if (err instanceof StalkerPortalError) throw err;
  }

  const allRes = await stalkerSessionRequest(
    session,
    { type: "itv", action: "get_all_channels" },
    30_000,
  );
  return unwrapStalkerRows(allRes.json).length;
}

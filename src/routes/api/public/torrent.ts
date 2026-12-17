import { createFileRoute } from "@tanstack/react-router";

import {
  addMagnetOrTorrent,
  assertPublicVideoUrl,
  createTorrentTranscodeStream,
  DEFAULT_BROWSER_UA,
  getTorrentFile,
  getTorrentSnapshot,
  getTorrentSubtitleVtt,
  probeTorrentFileMedia,
  removeTorrentSession,
  safePublicFetch,
} from "@/lib/torrent.server";

const SAFE_RANGE_RE = /^bytes=(\d*)-(\d*)$/;
/** Cap open-ended streaming chunks so Cloud Run / reverse proxies never buffer or drop huge responses. */
const MAX_P2P_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_WEBSEED_STREAM_CHUNK_BYTES = 8 * 1024 * 1024;

function buildContentDisposition(filename: string, inline: boolean): string {
  const safeName =
    filename
      .replace(/[\r\n\t\0]/g, " ")
      .replace(/[<>:"/\\|?*]+/g, "")
      .trim()
      .slice(0, 140) || "video.mp4";
  const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, "_") || "video.mp4";
  const encoded = encodeURIComponent(safeName);
  const mode = inline ? "inline" : "attachment";
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function parseSingleByteRange(
  rangeHeader: string | null,
  totalSize: number,
): { start: number; end: number } | "invalid" | null {
  if (!rangeHeader) return null;
  const match = SAFE_RANGE_RE.exec(rangeHeader.trim());
  if (!match) return null;
  const startStr = match[1] ?? "";
  const endStr = match[2] ?? "";
  if (!startStr && !endStr) return "invalid";

  let start: number;
  let end: number;

  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Math.min(totalSize - 1, Number(endStr)) : totalSize - 1;
  }

  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return "invalid";
  }

  return { start, end };
}

async function handlePost(request: Request): Promise<Response> {
  let body: { magnet?: unknown; torrentBase64?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "Invalid request payload." }, { status: 400 });
  }

  const magnet = typeof body?.magnet === "string" ? body.magnet.trim() : "";
  const torrentBase64 = typeof body?.torrentBase64 === "string" ? body.torrentBase64.trim() : "";

  if (!magnet && !torrentBase64) {
    return Response.json(
      { error: "Provide a magnet:? link or upload a .torrent file." },
      { status: 400 },
    );
  }

  try {
    const snapshot = await addMagnetOrTorrent({
      ...(magnet ? { magnet } : {}),
      ...(torrentBase64 ? { torrentBase64 } : {}),
    });
    return Response.json(snapshot, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not load torrent.";
    const status = /valid|start with|provide|too large|infohash|missing/i.test(msg) ? 400 : 502;
    return Response.json({ error: msg }, { status, headers: { "cache-control": "no-store" } });
  }
}

async function handleDelete(request: Request): Promise<Response> {
  const reqUrl = new URL(request.url);
  const infoHash = (reqUrl.searchParams.get("infoHash") ?? "").trim();
  if (!infoHash) {
    return Response.json({ error: "Missing infoHash." }, { status: 400 });
  }
  const removed = await removeTorrentSession(infoHash);
  return Response.json({ removed }, { status: 200, headers: { "cache-control": "no-store" } });
}

async function handleGetOrHead(request: Request, isHead: boolean): Promise<Response> {
  const reqUrl = new URL(request.url);
  const infoHash = (reqUrl.searchParams.get("infoHash") ?? "").trim();
  if (!infoHash) {
    return Response.json({ error: "Missing infoHash parameter." }, { status: 400 });
  }

  const fileParam = reqUrl.searchParams.get("file");

  // 1. Metadata & swarm status polling: GET /api/public/torrent?infoHash=<hash>
  if (fileParam === null) {
    const snapshot = await getTorrentSnapshot(infoHash);
    if (!snapshot) {
      return Response.json(
        { error: "Torrent session expired or not found. Re-add the magnet link." },
        { status: 404, headers: { "cache-control": "no-store" } },
      );
    }
    return Response.json(snapshot, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }

  // 2. File streaming / Subtitle / Live Transcode
  const fileIndex = Number(fileParam);
  if (!Number.isInteger(fileIndex) || fileIndex < 0) {
    return Response.json({ error: "Invalid file index." }, { status: 400 });
  }

  const found = getTorrentFile(infoHash, fileIndex);
  if (!found) {
    return Response.json(
      { error: "Torrent file not found or session expired." },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  }

  const { session, file } = found;

  // 2a. Subtitle track converted to WebVTT on the fly
  if (reqUrl.searchParams.get("sub") === "1") {
    try {
      const vtt = await getTorrentSubtitleVtt(infoHash, fileIndex, request.signal);
      if (!vtt) {
        return Response.json({ error: "Subtitle track unavailable." }, { status: 404 });
      }
      return new Response(isHead ? null : vtt, {
        status: 200,
        headers: {
          "content-type": "text/vtt; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not load subtitle track.";
      return Response.json({ error: msg }, { status: 502 });
    }
  }

  // 2a-ii. Media metadata probe (duration & codecs for seekable remux/transcode timeline)
  if (reqUrl.searchParams.get("probe") === "1") {
    const info = await probeTorrentFileMedia(session, file, request.signal);
    return Response.json(info, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }

  // 2b. Live FFmpeg stream: "remux" (zero-CPU video copy + AAC audio) or "transcode" (full H.264+AAC)
  const wantRemux = reqUrl.searchParams.get("remux") === "1";
  const wantTranscode = reqUrl.searchParams.get("transcode") === "1";
  if (wantRemux || wantTranscode) {
    if (isHead) {
      return new Response(null, {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    const startSecRaw = Number(reqUrl.searchParams.get("start") ?? "0");
    const startSec =
      Number.isFinite(startSecRaw) && startSecRaw > 0 && startSecRaw < 86_400 ? startSecRaw : 0;
    const audioParam = reqUrl.searchParams.get("audio")?.trim() ?? "";
    const audioIndex = /^\d+$/.test(audioParam) ? Math.min(63, Number(audioParam)) : 0;
    try {
      const stream = await createTorrentTranscodeStream(
        session,
        file,
        request.signal,
        wantRemux ? "remux" : "transcode",
        startSec,
        audioIndex,
      );
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-disposition": buildContentDisposition(
            file.name.replace(/\.[a-z0-9]{2,5}$/i, ".mp4"),
            true,
          ),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Live compatibility streaming failed.";
      return Response.json({ error: msg }, { status: 502 });
    }
  }

  const forceDownload = reqUrl.searchParams.get("download") === "1";
  // Chromium browsers play Matroska (.mkv) directly in <video> when served inline as video/webm
  const streamContentType = !forceDownload && file.ext === "mkv" ? "video/webm" : file.mimeType;

  // 2c. Direct HTTP WebSeed Range streaming (instant start & works on Cloudflare Workers!)
  if (file.webSeedUrl) {
    try {
      const validated = await assertPublicVideoUrl(file.webSeedUrl);
      const outgoingHeaders: Record<string, string> = { "user-agent": DEFAULT_BROWSER_UA };
      const incomingRange = request.headers.get("range");
      if (incomingRange && SAFE_RANGE_RE.test(incomingRange.trim())) {
        const parsedWsRange = parseSingleByteRange(incomingRange, file.length);
        if (parsedWsRange && parsedWsRange !== "invalid" && !forceDownload && file.length > 0) {
          const cappedEnd = Math.min(
            parsedWsRange.end,
            parsedWsRange.start + MAX_WEBSEED_STREAM_CHUNK_BYTES - 1,
          );
          outgoingHeaders["range"] = `bytes=${parsedWsRange.start}-${cappedEnd}`;
        } else {
          outgoingHeaders["range"] = incomingRange.trim();
        }
      } else if (!forceDownload && file.length > MAX_WEBSEED_STREAM_CHUNK_BYTES) {
        outgoingHeaders["range"] = `bytes=0-${MAX_WEBSEED_STREAM_CHUNK_BYTES - 1}`;
      }

      const upstream = await safePublicFetch(validated, {
        method: isHead ? "HEAD" : "GET",
        headers: outgoingHeaders,
        signal: request.signal,
      });

      if (upstream.ok || upstream.status === 206) {
        const respHeaders = new Headers({
          "content-type": streamContentType,
          "content-disposition": buildContentDisposition(file.name, !forceDownload),
          "accept-ranges": "bytes",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        const cl = upstream.headers.get("content-length");
        if (cl && /^\d+$/.test(cl)) respHeaders.set("content-length", cl);
        const cr = upstream.headers.get("content-range");
        if (cr) respHeaders.set("content-range", cr);

        if (isHead) {
          await upstream.body?.cancel().catch(() => {});
          return new Response(null, { status: upstream.status, headers: respHeaders });
        }
        return new Response(upstream.body, {
          status: upstream.status,
          headers: respHeaders,
        });
      }
      await upstream.body?.cancel().catch(() => {});
    } catch {
      // Fall through to P2P swarm if available
    }
  }

  // Edge metadata-only guard
  if (session.mode === "metadata-only") {
    return Response.json(
      {
        error:
          "This torrent has no HTTP WebSeed and requires a Node server runtime with TCP/UDP sockets to stream P2P peers.",
      },
      { status: 501, headers: { "cache-control": "no-store" } },
    );
  }

  // 2d. BitTorrent P2P HTTP 206 Range streaming (bounded chunks for instant seek & proxy safety!)
  if (file.length === 0) {
    return new Response(null, {
      status: 200,
      headers: {
        "content-type": file.mimeType,
        "content-length": "0",
        "accept-ranges": "bytes",
        "cache-control": "no-store",
      },
    });
  }

  const rangeResult = parseSingleByteRange(request.headers.get("range"), file.length);
  if (rangeResult === "invalid") {
    return new Response(null, {
      status: 416,
      headers: {
        "content-range": `bytes */${file.length}`,
        "cache-control": "no-store",
      },
    });
  }

  const start = rangeResult ? rangeResult.start : 0;
  let end = rangeResult ? rangeResult.end : file.length - 1;
  // Cap open-ended/large streaming requests: fast initial probe (1 piece / <=2 MB) at byte 0
  // so <video> parses headers & starts frame 1 immediately, then 4 MB per chunk after.
  const pieceLen = session.metadata?.pieceLength ?? 512 * 1024;
  const maxChunkBytes =
    start === 0
      ? Math.min(2 * 1024 * 1024, Math.max(512 * 1024, pieceLen))
      : MAX_P2P_STREAM_CHUNK_BYTES;
  const isBoundedStreamingChunk = !forceDownload && !isHead && end - start + 1 > maxChunkBytes;
  if (isBoundedStreamingChunk) {
    end = Math.min(file.length - 1, start + maxChunkBytes - 1);
  }

  const chunkSize = end - start + 1;
  const isPartial = Boolean(rangeResult) || isBoundedStreamingChunk;
  const status = isPartial ? 206 : 200;

  const headers = new Headers({
    "content-type": streamContentType,
    "content-length": String(chunkSize),
    "content-disposition": buildContentDisposition(file.name, !forceDownload),
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (isPartial) {
    headers.set("content-range", `bytes ${start}-${end}/${file.length}`);
  }

  if (isHead) {
    return new Response(null, { status, headers });
  }

  const stream = session.createFileRangeStream(file, start, end, request.signal);
  return new Response(stream, { status, headers });
}

export const Route = createFileRoute("/api/public/torrent")({
  server: {
    handlers: {
      POST: ({ request }) => handlePost(request),
      GET: ({ request }) => handleGetOrHead(request, false),
      HEAD: ({ request }) => handleGetOrHead(request, true),
      DELETE: ({ request }) => handleDelete(request),
    },
  },
});

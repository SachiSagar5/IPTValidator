import { createFileRoute } from "@tanstack/react-router";

import {
  assertPublicVideoUrl,
  cancelDownloadJob,
  createEdgeHlsStream,
  getDownloadJob,
  getDownloadToken,
  isRejectedMediaContentType,
  safeDownloadFilename,
  safePublicFetch,
  startDownload,
} from "@/lib/downloader.server";
import type { DownloadFormatKind } from "@/lib/downloader.types";

const SAFE_RANGE_RE = /^bytes=(\d*)-(\d*)$/;

function buildContentDisposition(filename: string): string {
  const asciiFallback =
    filename
      .replace(/[^\x20-\x7E]/g, "_")
      .replace(/["\\]/g, "")
      .trim() || "video.mp4";
  const encoded = encodeURIComponent(filename);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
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

async function handleStart(request: Request): Promise<Response> {
  let body: {
    url?: unknown;
    formatId?: unknown;
    ext?: unknown;
    title?: unknown;
    mode?: unknown;
    cookies?: unknown;
    directToken?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "Invalid request payload." }, { status: 400 });
  }

  if (!body || typeof body.url !== "string" || !body.url.trim()) {
    return Response.json({ error: "A video URL is required." }, { status: 400 });
  }

  const mode: DownloadFormatKind = body.mode === "audio" ? "audio" : "video";

  try {
    const result = await startDownload({
      url: body.url,
      ...(typeof body.formatId === "string" ? { formatId: body.formatId } : {}),
      ...(typeof body.ext === "string" ? { ext: body.ext } : {}),
      ...(typeof body.title === "string" ? { title: body.title } : {}),
      ...(typeof body.cookies === "string" && body.cookies.trim()
        ? { cookies: body.cookies.trim() }
        : {}),
      ...(typeof body.directToken === "string" && body.directToken.trim()
        ? { directToken: body.directToken.trim() }
        : {}),
      mode,
    });

    return Response.json(result, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not start video download.";
    const status = /not allowed|valid|invalid|supported/i.test(message) ? 400 : 502;
    return Response.json({ error: message }, { status });
  }
}

async function handleCancel(request: Request): Promise<Response> {
  const reqUrl = new URL(request.url);
  const jobId = (reqUrl.searchParams.get("job") ?? "").trim();
  if (!jobId) {
    return Response.json({ error: "Missing job ID." }, { status: 400 });
  }
  await cancelDownloadJob(jobId);
  return Response.json(
    { cancelled: true },
    { status: 200, headers: { "cache-control": "no-store" } },
  );
}

async function handleGetOrHead(request: Request, isHead: boolean): Promise<Response> {
  const reqUrl = new URL(request.url);

  // 1. Live job status polling: GET /api/public/download?job=<jobId>
  const jobId = (reqUrl.searchParams.get("job") ?? "").trim();
  if (jobId) {
    const job = await getDownloadJob(jobId);
    if (!job) {
      return Response.json(
        { error: "Download job expired or not found." },
        { status: 404, headers: { "cache-control": "no-store" } },
      );
    }
    return Response.json(job, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }

  // 2. Media download streaming: GET/HEAD /api/public/download?token=<token>
  const token = (reqUrl.searchParams.get("token") ?? "").trim();
  if (!token) {
    return Response.json({ error: "Missing download token." }, { status: 400 });
  }

  const entry = await getDownloadToken(token);
  if (!entry) {
    return Response.json(
      { error: "Download link expired. Click Download again to prepare a fresh link." },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  }

  const customNameParam = (reqUrl.searchParams.get("name") ?? "").trim();
  const filename = customNameParam
    ? safeDownloadFilename(customNameParam, entry.ext)
    : entry.filename;

  // 2a. Instant direct-proxy stream (zero disk buffering on server)
  if (entry.type === "direct-proxy") {
    try {
      const validated = await assertPublicVideoUrl(entry.url);
      const outgoingHeaders: Record<string, string> = { ...entry.headers };
      const incomingRange = request.headers.get("range");
      if (incomingRange && SAFE_RANGE_RE.test(incomingRange.trim())) {
        outgoingHeaders["range"] = incomingRange.trim();
      }

      const upstream = await safePublicFetch(validated, {
        method: isHead ? "HEAD" : "GET",
        headers: outgoingHeaders,
        signal: request.signal,
      });

      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {});
        return Response.json(
          { error: `Upstream source returned HTTP ${upstream.status}. Click Download to retry.` },
          { status: 502, headers: { "cache-control": "no-store" } },
        );
      }

      const upstreamCt = upstream.headers.get("content-type");
      if (isRejectedMediaContentType(upstreamCt)) {
        await upstream.body?.cancel().catch(() => {});
        return Response.json(
          { error: "Upstream source returned an unexpected page instead of video data." },
          { status: 502, headers: { "cache-control": "no-store" } },
        );
      }

      const respHeaders = new Headers({
        "content-type": entry.contentType,
        "content-disposition": buildContentDisposition(filename),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });

      const contentLength = upstream.headers.get("content-length");
      if (contentLength && /^\d+$/.test(contentLength)) {
        respHeaders.set("content-length", contentLength);
      } else if (entry.sizeBytes && upstream.status === 200) {
        respHeaders.set("content-length", String(entry.sizeBytes));
      }

      const contentRange = upstream.headers.get("content-range");
      if (contentRange) respHeaders.set("content-range", contentRange);

      const acceptRanges = upstream.headers.get("accept-ranges");
      respHeaders.set("accept-ranges", acceptRanges || "bytes");

      if (isHead) {
        await upstream.body?.cancel().catch(() => {});
        return new Response(null, { status: upstream.status, headers: respHeaders });
      }

      return new Response(upstream.body, {
        status: upstream.status,
        headers: respHeaders,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not stream video from source.";
      return Response.json(
        { error: msg },
        { status: 502, headers: { "cache-control": "no-store" } },
      );
    }
  }

  // 2b. Edge-compatible pure-JS HLS streaming assembly (works on Cloudflare Workers & Node)
  if (entry.type === "hls-proxy") {
    try {
      if (isHead) {
        const validated = await assertPublicVideoUrl(entry.url);
        const probe = await safePublicFetch(validated, {
          method: "HEAD",
          headers: entry.headers,
          signal: request.signal,
        });
        await probe.body?.cancel().catch(() => {});
        if (!probe.ok && probe.status !== 405) {
          return Response.json(
            { error: `Upstream HLS source returned HTTP ${probe.status}.` },
            { status: 502, headers: { "cache-control": "no-store" } },
          );
        }
        return new Response(null, {
          status: 200,
          headers: new Headers({
            "content-type": entry.contentType,
            "content-disposition": buildContentDisposition(filename),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          }),
        });
      }

      const { stream, isFmp4 } = await createEdgeHlsStream(
        entry.url,
        entry.headers,
        assertPublicVideoUrl,
        request.signal,
      );
      const actualExt: "mp4" | "ts" = isFmp4 ? "mp4" : "ts";
      const finalName = customNameParam
        ? safeDownloadFilename(customNameParam, actualExt)
        : safeDownloadFilename(filename.replace(/\.[a-z0-9]{2,4}$/i, ""), actualExt);

      return new Response(stream, {
        status: 200,
        headers: new Headers({
          "content-type": isFmp4 ? "video/mp4" : "video/mp2t",
          "content-disposition": buildContentDisposition(finalName),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not stream HLS video from source.";
      return Response.json(
        { error: msg },
        { status: 502, headers: { "cache-control": "no-store" } },
      );
    }
  }

  // 2c. Prepared disk file stream with full HEAD + HTTP Range support (Node server, reusable 15 min)
  const rangeResult = parseSingleByteRange(request.headers.get("range"), entry.sizeBytes);
  if (rangeResult === "invalid") {
    return new Response(null, {
      status: 416,
      headers: {
        "content-range": `bytes */${entry.sizeBytes}`,
        "cache-control": "no-store",
      },
    });
  }

  const start = rangeResult ? rangeResult.start : 0;
  const end = rangeResult ? rangeResult.end : entry.sizeBytes - 1;
  const chunkSize = end - start + 1;
  const status = rangeResult ? 206 : 200;

  const headers = new Headers({
    "content-type": entry.contentType,
    "content-length": String(chunkSize),
    "content-disposition": buildContentDisposition(filename),
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });

  if (rangeResult) {
    headers.set("content-range", `bytes ${start}-${end}/${entry.sizeBytes}`);
  }

  if (isHead) {
    return new Response(null, { status, headers });
  }

  const [{ createReadStream }, { Readable }] = await Promise.all([
    import("node:fs"),
    import("node:stream"),
  ]);
  const nodeStream = createReadStream(entry.filePath, { start, end });
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

  return new Response(webStream, { status, headers });
}

export const Route = createFileRoute("/api/public/download")({
  server: {
    handlers: {
      POST: ({ request }) => handleStart(request),
      GET: ({ request }) => handleGetOrHead(request, false),
      HEAD: ({ request }) => handleGetOrHead(request, true),
      DELETE: ({ request }) => handleCancel(request),
    },
  },
});

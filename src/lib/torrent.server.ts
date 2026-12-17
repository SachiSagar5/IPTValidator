/**
 * Dual-Mode Torrent Magnet Streaming Engine:
 * - On Node.js / Bun servers: full BitTorrent P2P client (DHT + UDP BEP-15 +
 *   HTTP BEP-3 + PEX + BEP-9 ut_metadata + seek-prioritized piece streaming +
 *   optional live FFmpeg compatibility transcode).
 * - On Cloudflare Workers / unenv edge runtimes: zero-crash pure Web-standard
 *   fallback (magnet & .torrent parsing, HTTP metadata lookup, WebSeed Range
 *   streaming). Never imports Node-only socket/BitTorrent modules statically.
 */

import { DEFAULT_BROWSER_UA, isPrivateIpLiteral } from "./downloader.edge";
import { assertPublicVideoUrl, safePublicFetch } from "./downloader.server";
import {
  bdecodeWithInfoSpan,
  bytesToUtf8,
  DEFAULT_PUBLIC_TRACKERS,
  fetchHttpTorrentMetadata,
  hexToBytes,
  isValidInfoHash,
  parseMagnetUri,
  parseTorrentMetadata,
  sha1Bytes,
  srtToWebVtt,
  type BencodeValue,
  type ParsedTorrentMetadata,
} from "./torrent.edge";
import type {
  TorrentAudioTrack,
  TorrentFileInfo,
  TorrentMediaProbe,
  TorrentRuntimeMode,
  TorrentSessionSnapshot,
  TorrentSessionStatus,
} from "./torrent.types";

const MAX_ACTIVE_SESSIONS = 6;
const SESSION_IDLE_TTL_MS = 20 * 60_000;
const MAX_PEERS_PER_TORRENT = 64;
const MAX_CONCURRENT_DIALS = 80;
const MAX_KNOWN_PEERS = 800;
const PEER_CONNECT_TIMEOUT_MS = 2_500;
const BLOCK_SIZE = 16 * 1024;
const MAX_PIPELINED_REQUESTS = 32;
const BLOCK_TIMEOUT_MS = 3_500;
const HEDGE_AFTER_MS = 900;
const READ_AHEAD_PIECES = 24;
const MAX_MEMORY_CACHE_BYTES = 48 * 1024 * 1024;

// ── Dynamic Node-Only Runtime Probes (Safe on Cloudflare Workers / unenv) ────

function isUnenvError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /unenv|not implemented/i.test(msg);
}

type NodeDeps = {
  net: typeof import("node:net");
  dgram: typeof import("node:dgram");
  dns: typeof import("node:dns/promises");
  http: typeof import("node:http");
  fsp: typeof import("node:fs/promises");
  os: typeof import("node:os");
  path: typeof import("node:path");
  childProcess: typeof import("node:child_process");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  DHT: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Protocol: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  utMetadata: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  utPex: any;
};

let nodeDepsPromise: Promise<NodeDeps | null> | null = null;
let ffmpegChecked: Promise<boolean> | null = null;

async function loadNodeTorrentDeps(): Promise<NodeDeps | null> {
  if (nodeDepsPromise) return nodeDepsPromise;

  nodeDepsPromise = (async () => {
    const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator;
    if (nav?.userAgent && /cloudflare-workers/i.test(nav.userAgent)) {
      return null;
    }

    try {
      // Dynamic specifier variables keep Rolldown/Nitro from bundling Node-only
      // socket libraries into the Cloudflare Workers edge build.
      const mNet = "node:net";
      const mDgram = "node:dgram";
      const mDns = "node:dns/promises";
      const mHttp = "node:http";
      const mFsp = "node:fs/promises";
      const mOs = "node:os";
      const mPath = "node:path";
      const mCp = "node:child_process";
      const mDht = "bittorrent-dht";
      const mProto = "bittorrent-protocol";
      const mUtMeta = "ut_metadata";
      const mUtPex = "ut_pex";

      const [
        net,
        dgram,
        dns,
        http,
        fsp,
        os,
        path,
        childProcess,
        dhtMod,
        protoMod,
        utMetaMod,
        utPexMod,
      ] = await Promise.all([
        import(/* @vite-ignore */ mNet),
        import(/* @vite-ignore */ mDgram),
        import(/* @vite-ignore */ mDns),
        import(/* @vite-ignore */ mHttp),
        import(/* @vite-ignore */ mFsp),
        import(/* @vite-ignore */ mOs),
        import(/* @vite-ignore */ mPath),
        import(/* @vite-ignore */ mCp),
        import(/* @vite-ignore */ mDht),
        import(/* @vite-ignore */ mProto),
        import(/* @vite-ignore */ mUtMeta),
        import(/* @vite-ignore */ mUtPex),
      ]);

      // Probe real UDP socket + tmpdir creation to ensure we are not on unenv stubs.
      const probeDir = path.join(os.tmpdir(), "sc-tor-probe");
      await fsp.mkdir(probeDir, { recursive: true, mode: 0o700 });
      const sock = dgram.createSocket("udp4");
      await new Promise<void>((resolve, reject) => {
        sock.once("error", reject);
        sock.bind(0, () => {
          try {
            sock.close();
          } catch {
            // ignore
          }
          resolve();
        });
      });

      return {
        net,
        dgram,
        dns,
        http,
        fsp,
        os,
        path,
        childProcess,
        DHT: dhtMod.default ?? dhtMod,
        Protocol: protoMod.default ?? protoMod,
        utMetadata: utMetaMod.default ?? utMetaMod,
        utPex: utPexMod.default ?? utPexMod,
      };
    } catch (err) {
      if (!isUnenvError(err)) {
        // Environment lacks socket/fs capability — gracefully fall back to edge mode.
      }
      return null;
    }
  })();

  return nodeDepsPromise;
}

export async function isTorrentTranscodeAvailable(): Promise<boolean> {
  if (ffmpegChecked) return ffmpegChecked;
  ffmpegChecked = (async () => {
    const deps = await loadNodeTorrentDeps();
    if (!deps) return false;
    return new Promise<boolean>((resolve) => {
      try {
        const child = deps.childProcess.spawn("ffmpeg", ["-version"], {
          stdio: "ignore",
          shell: false,
        });
        child.on("error", () => resolve(false));
        child.on("close", (code) => resolve(code === 0));
      } catch {
        resolve(false);
      }
    });
  })();
  return ffmpegChecked;
}

// ── Shared BitTorrent DHT Singleton (Node Only) ──────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sharedDht: any = null;

async function getSharedDht(deps: NodeDeps) {
  if (sharedDht && !sharedDht.destroyed) return sharedDht;
  const dht = new deps.DHT({
    bootstrap: [
      "router.bittorrent.com:6881",
      "dht.transmissionbt.com:6881",
      "router.utorrent.com:6881",
    ],
  });
  dht.on("error", () => {
    // suppress transient UDP socket errors
  });
  sharedDht = dht;
  return dht;
}

// ── Helpers: Random Peer ID, Binary Percent-Encoding, Speed Meter ────────────

function generatePeerId(): Uint8Array {
  const out = new Uint8Array(20);
  const prefix = new TextEncoder().encode("-SC0100-");
  out.set(prefix, 0);
  crypto.getRandomValues(out.subarray(8));
  return out;
}

function percentEncodeBytes(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (
      (b >= 0x30 && b <= 0x39) ||
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      b === 0x2d ||
      b === 0x2e ||
      b === 0x5f ||
      b === 0x7e
    ) {
      out += String.fromCharCode(b);
    } else {
      out += `%${b.toString(16).padStart(2, "0").toUpperCase()}`;
    }
  }
  return out;
}

function parseCompactPeers(buf: Uint8Array): Array<{ ip: string; port: number }> {
  const out: Array<{ ip: string; port: number }> = [];
  for (let i = 0; i + 6 <= buf.length; i += 6) {
    const ip = `${buf[i]}.${buf[i + 1]}.${buf[i + 2]}.${buf[i + 3]}`;
    const port = (buf[i + 4]! << 8) | buf[i + 5]!;
    if (port > 0 && port <= 65535 && !isPrivateIpLiteral(ip)) {
      out.push({ ip, port });
    }
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// ── Active Peer & Piece State ────────────────────────────────────────────────

type ConnectedPeer = {
  key: string;
  ip: string;
  port: number;
  socket: import("node:net").Socket;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  wire: any;
  connectedAt: number;
  handshakeDone: boolean;
  bytesReceived: number;
  chokedSince: number;
  lastActiveAt: number;
  timeouts: number;
  inFlightBlocks: Set<string>;
};

type PendingBlockReq = {
  peerKey: string;
  sentAt: number;
};

type PieceWork = {
  index: number;
  length: number;
  blockCount: number;
  buffer: Uint8Array;
  receivedBlocks: Uint8Array; // 0 = missing, 1 = received
  receivedCount: number;
  pendingBlocks: Map<number, PendingBlockReq[]>;
  verifying: boolean;
};

type ReadWindow = {
  id: number;
  startPiece: number;
  endPiece: number;
  criticalPieces: number[];
  priority: "high" | "low";
};

type StreamCursor = {
  nextPiece: number;
  fileFirstPiece: number;
  fileLastPiece: number;
  updatedAt: number;
};

class TorrentSession {
  readonly infoHash: string;
  readonly infoHashBuf: Uint8Array;
  readonly peerId: Uint8Array;
  readonly createdAt = Date.now();
  lastActivityAt = Date.now();

  name: string;
  status: TorrentSessionStatus = "fetching-metadata";
  mode: TorrentRuntimeMode = "p2p";
  trackers: string[];
  webSeeds: string[];
  metadata: ParsedTorrentMetadata | null = null;
  error?: string;
  notice?: string;

  private deps: NodeDeps | null = null;
  private tmpDir: string | null = null;
  private destroyed = false;
  private knownPeers = new Map<string, { ip: string; port: number; tried: boolean }>();
  private pendingDials = new Map<string, import("node:net").Socket>();
  private peers = new Map<string, ConnectedPeer>();
  private verifiedPieces = new Set<number>();
  private pieceMemoryCache = new Map<number, Uint8Array>();
  private pieceMemoryBytes = 0;
  private pieceWork = new Map<number, PieceWork>();
  private pieceWaiters = new Map<number, Set<() => void>>();
  private metadataWaiters = new Set<() => void>();
  private readWindows = new Map<number, ReadWindow>();
  private lastStreamCursor: StreamCursor | null = null;
  private nextWindowId = 1;
  private speedSamples: Array<{ at: number; bytes: number }> = [];
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private dhtHandler: ((peer: { host?: string; port?: number }, hash: Buffer) => void) | null =
    null;
  private activeDht: ReturnType<typeof getSharedDht> extends Promise<infer T> ? T | null : null =
    null;

  constructor(params: {
    infoHash: string;
    name?: string;
    trackers: string[];
    webSeeds: string[];
    initialMetadata?: ParsedTorrentMetadata;
  }) {
    this.infoHash = params.infoHash.toLowerCase();
    this.infoHashBuf = hexToBytes(this.infoHash);
    this.peerId = generatePeerId();
    this.name = params.name || `Torrent ${this.infoHash.slice(0, 8)}`;
    this.trackers = [...new Set([...params.trackers, ...DEFAULT_PUBLIC_TRACKERS])].slice(0, 30);
    this.webSeeds = [...params.webSeeds];

    if (params.initialMetadata) {
      this.applyMetadata(params.initialMetadata);
    }
  }

  touch() {
    this.lastActivityAt = Date.now();
  }

  private recordDownloadBytes(bytes: number) {
    const now = Date.now();
    this.speedSamples.push({ at: now, bytes });
    const cutoff = now - 3_500;
    while (this.speedSamples.length > 0 && this.speedSamples[0]!.at < cutoff) {
      this.speedSamples.shift();
    }
  }

  getDownloadSpeedBps(): number {
    const now = Date.now();
    const cutoff = now - 3_500;
    while (this.speedSamples.length > 0 && this.speedSamples[0]!.at < cutoff) {
      this.speedSamples.shift();
    }
    if (this.speedSamples.length === 0) return 0;
    let total = 0;
    for (const s of this.speedSamples) total += s.bytes;
    return Math.round(total / 3.5);
  }

  async start(exactSource?: string) {
    this.touch();
    this.deps = await loadNodeTorrentDeps();

    // 1. Start fast HTTP `.torrent` metadata race in parallel (works on BOTH Edge & Node!)
    if (!this.metadata) {
      void fetchHttpTorrentMetadata(
        {
          infoHash: this.infoHash,
          raw: `magnet:?xt=urn:btih:${this.infoHash}`,
          name: this.name,
          trackers: this.trackers,
          webSeeds: this.webSeeds,
          ...(exactSource ? { exactSource } : {}),
        },
        assertPublicVideoUrl,
      )
        .then((meta) => {
          if (meta && !this.metadata && !this.destroyed) {
            this.applyMetadata(meta);
          }
        })
        .catch(() => {
          // ignore mirror failures; P2P ut_metadata will fetch it on Node
        });
    }

    // 2. Edge / Cloudflare Workers fallback (no raw TCP/UDP sockets)
    if (!this.deps) {
      this.mode = this.webSeeds.length > 0 ? "webseed" : "metadata-only";
      if (!this.metadata) {
        const meta = await fetchHttpTorrentMetadata(
          {
            infoHash: this.infoHash,
            raw: `magnet:?xt=urn:btih:${this.infoHash}`,
            name: this.name,
            trackers: this.trackers,
            webSeeds: this.webSeeds,
            ...(exactSource ? { exactSource } : {}),
          },
          assertPublicVideoUrl,
        );
        if (meta && !this.destroyed) {
          this.applyMetadata(meta);
        }
      }
      if (this.metadata) {
        const hasAnyWebSeed = this.metadata.files.some((f) => Boolean(f.webSeedUrl));
        this.mode = hasAnyWebSeed ? "webseed" : "metadata-only";
        if (!hasAnyWebSeed) {
          this.notice =
            "File list loaded via torrent metadata cache. Direct P2P peer sockets require a Node server runtime; magnets with HTTP WebSeeds stream directly on edge deployments.";
        }
      } else {
        this.status = "error";
        this.error =
          "Could not resolve torrent metadata in edge-only mode. Upload the .torrent file directly or use a magnet link with a public metadata mirror / WebSeed.";
      }
      this.notifyMetadataWaiters();
      return;
    }

    // 3. Node.js Full P2P BitTorrent Swarm
    this.mode = "p2p";
    this.tmpDir = this.deps.path.join(this.deps.os.tmpdir(), `sc-tor-${this.infoHash}`);
    await this.deps.fsp.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });

    // Start DHT peer discovery
    void this.startDhtDiscovery();
    // Start HTTP + UDP tracker announcements immediately and every 30s
    void this.announceAllTrackers();
    this.announceTimer = setInterval(() => {
      if (!this.destroyed && (this.getUnchokedPeerCount() < 12 || this.peers.size < 30)) {
        void this.announceAllTrackers();
        void this.lookupDht();
      }
    }, 30_000);

    // Run fast piece request scheduler (100ms) + dead-weight peer rotation (every 2s)
    let tickCount = 0;
    this.schedulerTimer = setInterval(() => {
      if (this.destroyed) return;
      tickCount++;
      if (tickCount % 20 === 0) {
        this.pruneSlowPeers();
      }
      this.pumpConnections();
      this.schedulePieces();
    }, 100);
  }

  private applyMetadata(meta: ParsedTorrentMetadata) {
    if (this.metadata) return;
    this.metadata = meta;
    this.name = meta.name || this.name;
    this.status = "ready";
    for (const tr of meta.trackers) {
      if (!this.trackers.includes(tr) && this.trackers.length < 36) {
        this.trackers.push(tr);
      }
    }
    for (const ws of meta.webSeeds) {
      if (!this.webSeeds.includes(ws)) this.webSeeds.push(ws);
    }
    this.notifyMetadataWaiters();
    this.schedulePieces();
  }

  private notifyMetadataWaiters() {
    for (const resolve of this.metadataWaiters) resolve();
    this.metadataWaiters.clear();
  }

  waitForMetadata(timeoutMs: number): Promise<boolean> {
    if (this.metadata || this.status === "error") {
      return Promise.resolve(Boolean(this.metadata));
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.metadataWaiters.delete(done);
        resolve(Boolean(this.metadata));
      };
      const timer = setTimeout(done, timeoutMs);
      this.metadataWaiters.add(done);
    });
  }

  private async startDhtDiscovery() {
    if (!this.deps || this.destroyed) return;
    try {
      const dht = await getSharedDht(this.deps);
      this.activeDht = dht;
      this.dhtHandler = (peer: { host?: string; port?: number }, hash: Buffer) => {
        if (this.destroyed) return;
        if (hash && hash.toString("hex").toLowerCase() !== this.infoHash) return;
        if (peer?.host && peer?.port) {
          this.addPeerCandidate(peer.host, peer.port);
        }
      };
      dht.on("peer", this.dhtHandler);
      dht.lookup(this.infoHash);
    } catch {
      // DHT optional if UDP is restricted
    }
  }

  private async lookupDht() {
    try {
      if (this.activeDht && !this.activeDht.destroyed) {
        this.activeDht.lookup(this.infoHash);
      }
    } catch {
      // ignore
    }
  }

  private async announceAllTrackers() {
    if (!this.deps || this.destroyed) return;
    const tasks = this.trackers.slice(0, 18).map((tr) => {
      if (/^https?:\/\//i.test(tr)) return this.announceHttpTracker(tr);
      if (/^udp:\/\//i.test(tr)) return this.announceUdpTracker(tr);
      return Promise.resolve();
    });
    await Promise.allSettled(tasks);
  }

  private async announceHttpTracker(trackerUrl: string) {
    if (this.destroyed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    try {
      const validated = await assertPublicVideoUrl(trackerUrl);
      const sep = validated.search ? "&" : "?";
      const fullUrl =
        `${validated.toString()}${sep}` +
        `info_hash=${percentEncodeBytes(this.infoHashBuf)}` +
        `&peer_id=${percentEncodeBytes(this.peerId)}` +
        `&port=6881&uploaded=0&downloaded=0&left=1000000&compact=1&numwant=50&event=started`;
      const res = await safePublicFetch(new URL(fullUrl), {
        method: "GET",
        headers: { "user-agent": DEFAULT_BROWSER_UA },
        signal: controller.signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      const raw = new Uint8Array(await res.arrayBuffer());
      if (raw.byteLength === 0 || raw.byteLength > 256 * 1024) return;
      const decoded = bdecodeWithInfoSpan(raw).value;
      if (
        !decoded ||
        typeof decoded !== "object" ||
        Array.isArray(decoded) ||
        decoded instanceof Uint8Array
      ) {
        return;
      }
      const dict = decoded as Record<string, BencodeValue>;
      const peersVal = dict["peers"];
      if (peersVal instanceof Uint8Array) {
        for (const p of parseCompactPeers(peersVal)) {
          this.addPeerCandidate(p.ip, p.port);
        }
      } else if (Array.isArray(peersVal)) {
        for (const item of peersVal) {
          if (
            item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            !(item instanceof Uint8Array)
          ) {
            const pDict = item as Record<string, BencodeValue>;
            const ip = bytesToUtf8(pDict["ip"]).trim();
            const port = pDict["port"];
            if (ip && typeof port === "number") {
              this.addPeerCandidate(ip, port);
            }
          }
        }
      }
    } catch {
      // tracker unreachable or blocked
    } finally {
      clearTimeout(timer);
    }
  }

  private async announceUdpTracker(trackerUrl: string) {
    if (!this.deps || this.destroyed) return;
    let parsed: URL;
    try {
      parsed = new URL(trackerUrl);
    } catch {
      return;
    }
    const host = parsed.hostname.toLowerCase();
    const port = Number(parsed.port) || 80;
    if (!host || port < 1 || port > 65535) return;

    // SSRF guard on UDP tracker hostname!
    let targetIp: string;
    try {
      const looked = await this.deps.dns.lookup(host, { family: 4 });
      if (!looked.address || isPrivateIpLiteral(looked.address)) return;
      targetIp = looked.address;
    } catch {
      return;
    }

    const sock = this.deps.dgram.createSocket("udp4");
    const txId1 = (Math.random() * 0xffffffff) >>> 0;
    const txId2 = (Math.random() * 0xffffffff) >>> 0;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          sock.close();
        } catch {
          // ignore
        }
        resolve();
      };

      const timer = setTimeout(finish, 4_500);
      sock.on("error", finish);

      sock.on("message", (msg: Buffer) => {
        if (this.destroyed || msg.length < 8) return;
        const action = msg.readUInt32BE(0);
        const rxTx = msg.readUInt32BE(4);

        // Step 1 response: connect (action 0)
        if (action === 0 && rxTx === txId1 && msg.length >= 16) {
          const connHi = msg.readUInt32BE(8);
          const connLo = msg.readUInt32BE(12);

          // Step 2 request: announce (98 bytes, BEP-15)
          const req = Buffer.alloc(98);
          req.writeUInt32BE(connHi, 0);
          req.writeUInt32BE(connLo, 4);
          req.writeUInt32BE(1, 8); // action = announce
          req.writeUInt32BE(txId2, 12);
          Buffer.from(this.infoHashBuf).copy(req, 16);
          Buffer.from(this.peerId).copy(req, 36);
          req.writeBigUInt64BE(0n, 56); // downloaded
          req.writeBigUInt64BE(1_000_000n, 64); // left
          req.writeBigUInt64BE(0n, 72); // uploaded
          req.writeUInt32BE(2, 80); // event = started
          req.writeUInt32BE(0, 84); // IP = default
          req.writeUInt32BE((Math.random() * 0xffffffff) >>> 0, 88); // key
          req.writeInt32BE(50, 92); // num_want
          req.writeUInt16BE(6881, 96); // port
          sock.send(req, port, targetIp);
          return;
        }

        // Step 2 response: announce (action 1)
        if (action === 1 && rxTx === txId2 && msg.length >= 20) {
          const compact = new Uint8Array(msg.buffer, msg.byteOffset + 20, msg.length - 20);
          for (const p of parseCompactPeers(compact)) {
            this.addPeerCandidate(p.ip, p.port);
          }
          finish();
        }
      });

      // Step 1 request: connect (16 bytes, BEP-15 magic 0x41727101980)
      const connectBuf = Buffer.alloc(16);
      connectBuf.writeUInt32BE(0x00000417, 0);
      connectBuf.writeUInt32BE(0x27101980, 4);
      connectBuf.writeUInt32BE(0, 8); // action = connect
      connectBuf.writeUInt32BE(txId1, 12);
      sock.send(connectBuf, port, targetIp);
    });
  }

  private addPeerCandidate(ip: string, port: number) {
    if (this.destroyed || !this.deps) return;
    if (!ip || port < 1 || port > 65535) return;
    // Only connect to literal public IP addresses (never hostnames or private/loopback/metadata IPs)
    if (this.deps.net.isIP(ip) === 0 || isPrivateIpLiteral(ip)) return;
    const key = `${ip}:${port}`;
    if (this.knownPeers.has(key) || this.knownPeers.size >= MAX_KNOWN_PEERS) return;
    this.knownPeers.set(key, { ip, port, tried: false });
    if (this.peers.size < MAX_PEERS_PER_TORRENT && this.pendingDials.size < MAX_CONCURRENT_DIALS) {
      this.pumpConnections();
    }
  }

  private getUnchokedPeerCount(): number {
    let n = 0;
    for (const peer of this.peers.values()) {
      if (peer.handshakeDone && !peer.wire.peerChoking) n++;
    }
    return n;
  }

  private hasUntriedCandidates(): boolean {
    for (const c of this.knownPeers.values()) {
      if (!c.tried) return true;
    }
    return false;
  }

  /**
   * Evicts choked, unresponsive, or stalled peers so faster seeders from `knownPeers`
   * can take their slots instead of dead-weight peers filling the swarm cap.
   */
  private pruneSlowPeers() {
    if (this.destroyed) return;
    const now = Date.now();
    const hasFresh = this.hasUntriedCandidates();
    const toDrop: ConnectedPeer[] = [];

    for (const peer of this.peers.values()) {
      const age = now - peer.connectedAt;
      if (!peer.handshakeDone && age > 5_000) {
        toDrop.push(peer);
        continue;
      }
      if (peer.timeouts >= 3 && peer.bytesReceived === 0) {
        toDrop.push(peer);
        continue;
      }
      if (hasFresh && this.metadata) {
        // Choked for > 10s without sending any bytes — rotate in a fresh peer
        if (peer.wire.peerChoking && peer.bytesReceived === 0 && now - peer.chokedSince > 10_000) {
          toDrop.push(peer);
          continue;
        }
        // Unchoked with active playback demand, but idle for > 12s with 0 bytes
        if (
          !peer.wire.peerChoking &&
          peer.bytesReceived === 0 &&
          this.readWindows.size > 0 &&
          age > 12_000
        ) {
          toDrop.push(peer);
        }
      }
    }

    for (const peer of toDrop) {
      try {
        peer.socket.destroy();
      } catch {
        // ignore
      }
      try {
        peer.wire.destroy();
      } catch {
        // ignore
      }
    }
  }

  private pumpConnections() {
    if (!this.deps || this.destroyed) return;
    if (this.peers.size >= MAX_PEERS_PER_TORRENT) return;
    if (this.pendingDials.size >= MAX_CONCURRENT_DIALS) return;
    for (const [, candidate] of this.knownPeers) {
      if (this.peers.size >= MAX_PEERS_PER_TORRENT) break;
      if (this.pendingDials.size >= MAX_CONCURRENT_DIALS) break;
      if (candidate.tried) continue;
      candidate.tried = true;
      this.connectToPeer(candidate.ip, candidate.port);
    }
  }

  private releasePeerPendingBlocks(peerKey: string) {
    for (const work of this.pieceWork.values()) {
      for (const [blockIdx, list] of work.pendingBlocks) {
        const filtered = list.filter((req) => req.peerKey !== peerKey);
        if (filtered.length === 0) {
          work.pendingBlocks.delete(blockIdx);
        } else if (filtered.length !== list.length) {
          work.pendingBlocks.set(blockIdx, filtered);
        }
      }
    }
  }

  private connectToPeer(ip: string, port: number) {
    if (!this.deps || this.destroyed) return;
    const key = `${ip}:${port}`;
    if (this.peers.has(key) || this.pendingDials.has(key)) return;

    const socket = this.deps.net.connect({ host: ip, port });
    socket.setTimeout(PEER_CONNECT_TIMEOUT_MS);
    this.pendingDials.set(key, socket);

    const abortDial = () => {
      this.pendingDials.delete(key);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    };

    socket.once("error", abortDial);
    socket.once("timeout", abortDial);
    socket.once("close", () => {
      this.pendingDials.delete(key);
    });

    socket.once("connect", () => {
      this.pendingDials.delete(key);
      if (this.destroyed || !this.deps || this.peers.size >= MAX_PEERS_PER_TORRENT) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        return;
      }

      socket.removeListener("error", abortDial);
      socket.removeListener("timeout", abortDial);
      socket.setTimeout(8_000);

      const wire = new this.deps.Protocol();
      const now = Date.now();
      const peer: ConnectedPeer = {
        key,
        ip,
        port,
        socket,
        wire,
        connectedAt: now,
        handshakeDone: false,
        bytesReceived: 0,
        chokedSince: now,
        lastActiveAt: now,
        timeouts: 0,
        inFlightBlocks: new Set(),
      };
      this.peers.set(key, peer);

      const cleanup = () => {
        if (!this.peers.has(key)) return;
        this.peers.delete(key);
        this.releasePeerPendingBlocks(key);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        try {
          wire.destroy();
        } catch {
          // ignore
        }
      };

      // Attach ut_metadata (BEP-9) and ut_pex (BEP-11)
      wire.use(this.deps.utMetadata());
      wire.use(this.deps.utPex());

      wire.ut_metadata.on("metadata", (rawMeta: Uint8Array) => {
        if (this.metadata || this.destroyed) return;
        void parseTorrentMetadata(new Uint8Array(rawMeta), {
          expectedInfoHash: this.infoHash,
          extraWebSeeds: this.webSeeds,
          extraTrackers: this.trackers,
        })
          .then((meta) => {
            if (!this.destroyed && !this.metadata) {
              this.applyMetadata(meta);
            }
          })
          .catch(() => {
            // invalid metadata payload from peer
          });
      });

      wire.ut_pex.on("peer", (peerAddr: string) => {
        const idx = peerAddr.lastIndexOf(":");
        if (idx <= 0) return;
        const pIp = peerAddr.slice(0, idx);
        const pPort = Number(peerAddr.slice(idx + 1));
        if (pIp && Number.isInteger(pPort)) {
          this.addPeerCandidate(pIp, pPort);
        }
      });

      wire.on("handshake", () => {
        peer.handshakeDone = true;
        peer.lastActiveAt = Date.now();
        socket.setTimeout(35_000);
        try {
          wire.setKeepAlive(true);
          wire.interested();
        } catch {
          // ignore
        }
        if (!this.metadata) {
          try {
            wire.ut_metadata.fetch();
          } catch {
            // peer may not support ut_metadata
          }
        }
      });

      wire.on("extended", (ext: string) => {
        if (ext === "handshake" && !this.metadata) {
          try {
            wire.ut_metadata.fetch();
          } catch {
            // ignore
          }
        }
      });

      wire.on("bitfield", () => {
        peer.lastActiveAt = Date.now();
        wire.interested();
        this.schedulePieces();
      });

      wire.on("have-all", () => {
        peer.lastActiveAt = Date.now();
        wire.interested();
        this.schedulePieces();
      });

      wire.on("have", () => {
        peer.lastActiveAt = Date.now();
        wire.interested();
        this.schedulePieces();
      });

      wire.on("choke", () => {
        peer.chokedSince = Date.now();
        peer.inFlightBlocks.clear();
        this.releasePeerPendingBlocks(key);
        this.schedulePieces();
      });

      wire.on("unchoke", () => {
        peer.lastActiveAt = Date.now();
        this.schedulePieces();
      });

      wire.on("close", cleanup);
      wire.on("error", cleanup);
      socket.on("timeout", cleanup);
      socket.on("error", cleanup);
      socket.on("close", cleanup);

      socket.pipe(wire).pipe(socket);
      try {
        wire.handshake(this.infoHash, Buffer.from(this.peerId), { dht: true, fast: true });
      } catch {
        cleanup();
      }
    });
  }

  // ── Seek-Prioritized Piece Scheduler & SHA-1 Verification ──────────────────

  private getPieceLength(pieceIndex: number): number {
    if (!this.metadata) return 0;
    if (pieceIndex < this.metadata.pieceCount - 1) return this.metadata.pieceLength;
    const rem = this.metadata.totalSize - pieceIndex * this.metadata.pieceLength;
    return rem > 0 ? rem : this.metadata.pieceLength;
  }

  private resolvePieceFilePath(pieceIndex: number): string {
    if (!this.deps || !this.tmpDir) throw new Error("Storage unavailable.");
    const full = this.deps.path.resolve(this.tmpDir, `p-${pieceIndex}.bin`);
    if (!full.startsWith(this.tmpDir + this.deps.path.sep)) {
      throw new Error("Invalid piece storage path.");
    }
    return full;
  }

  private getPriorityPieceList(): number[] {
    if (!this.metadata) return [];
    const maxPiece = this.metadata.pieceCount - 1;
    const ordered: number[] = [];
    const seen = new Set<number>();

    const push = (idx: number) => {
      if (idx < 0 || idx > maxPiece || seen.has(idx) || this.verifiedPieces.has(idx)) return;
      seen.add(idx);
      ordered.push(idx);
    };

    // 1. Active streaming windows: HIGH priority (video) first, newest-first so seeks
    // (moov atom / scrub) never get starved by older streams or subtitle reads!
    const allWindows = [...this.readWindows.values()].sort((a, b) => {
      if (a.priority !== b.priority) return a.priority === "high" ? -1 : 1;
      return b.id - a.id;
    });

    // Pass A: immediate next 3 pieces of every active read window come FIRST
    for (const win of allWindows) {
      const urgentLimit = Math.min(maxPiece, win.endPiece, win.startPiece + 2);
      for (let p = win.startPiece; p <= urgentLimit; p++) {
        push(p);
      }
      if (win.priority === "high") {
        for (const c of win.criticalPieces) push(c);
      }
    }

    // Pass B: sequential read-ahead buffer for active windows (bounded with Math.min!)
    for (const win of allWindows) {
      const aheadLimit = Math.min(maxPiece, win.endPiece, win.startPiece + READ_AHEAD_PIECES);
      for (let p = win.startPiece; p <= aheadLimit && ordered.length < 44; p++) {
        push(p);
      }
    }

    // 2. Continuous background read-ahead from the most recent active video stream cursor!
    // Keeps pieces ahead of the player pre-cached in RAM between HTTP 206 chunk requests.
    if (
      ordered.length < 24 &&
      this.lastStreamCursor &&
      Date.now() - this.lastStreamCursor.updatedAt < 180_000
    ) {
      const cur = this.lastStreamCursor;
      push(cur.fileLastPiece);
      if (cur.fileLastPiece > cur.fileFirstPiece) push(cur.fileLastPiece - 1);
      const aheadEnd = Math.min(maxPiece, cur.fileLastPiece, cur.nextPiece + READ_AHEAD_PIECES);
      for (let p = cur.nextPiece; p <= aheadEnd && ordered.length < 36; p++) {
        push(p);
      }
    }

    // 3. If no active stream yet, pre-buffer head (4 pieces) + tail (2 pieces) of the largest
    // video file so MP4 moov-at-end and MKV Cues load nearly instantaneously on Watch!
    if (ordered.length === 0) {
      const primaryVideo = [...this.metadata.files]
        .filter((f) => f.kind === "video")
        .sort((a, b) => b.length - a.length)[0];
      if (primaryVideo && primaryVideo.length > 0) {
        const firstP = Math.floor(primaryVideo.offset / this.metadata.pieceLength);
        const lastP = Math.floor(
          (primaryVideo.offset + primaryVideo.length - 1) / this.metadata.pieceLength,
        );
        push(firstP);
        push(firstP + 1);
        push(lastP);
        if (lastP > firstP) push(lastP - 1);
        push(firstP + 2);
        push(firstP + 3);
      }
    }

    return ordered;
  }

  private getOrCreatePieceWork(pieceIndex: number): PieceWork {
    const existing = this.pieceWork.get(pieceIndex);
    if (existing) return existing;
    const length = this.getPieceLength(pieceIndex);
    const blockCount = Math.ceil(length / BLOCK_SIZE);
    const work: PieceWork = {
      index: pieceIndex,
      length,
      blockCount,
      buffer: new Uint8Array(length),
      receivedBlocks: new Uint8Array(blockCount),
      receivedCount: 0,
      pendingBlocks: new Map(),
      verifying: false,
    };
    this.pieceWork.set(pieceIndex, work);
    return work;
  }

  private schedulePieces() {
    if (!this.metadata || this.destroyed) return;
    const now = Date.now();

    // Expire timed-out block requests so faster peers take over promptly
    for (const work of this.pieceWork.values()) {
      for (const [blockIdx, reqs] of work.pendingBlocks) {
        const alive: PendingBlockReq[] = [];
        for (const req of reqs) {
          if (now - req.sentAt > BLOCK_TIMEOUT_MS) {
            const p = this.peers.get(req.peerKey);
            if (p) {
              p.inFlightBlocks.delete(`${work.index}:${blockIdx}`);
              p.timeouts++;
            }
          } else {
            alive.push(req);
          }
        }
        if (alive.length === 0) {
          work.pendingBlocks.delete(blockIdx);
        } else if (alive.length !== reqs.length) {
          work.pendingBlocks.set(blockIdx, alive);
        }
      }
    }

    const priorityPieces = this.getPriorityPieceList();
    if (priorityPieces.length === 0) return;

    const urgentSet = new Set(priorityPieces.slice(0, 3));

    // Sort unchoked peers fastest-first so high-throughput seeders serve immediate playback pieces
    const readyPeers: ConnectedPeer[] = [];
    for (const peer of this.peers.values()) {
      if (!peer.handshakeDone) continue;
      if (peer.wire.peerChoking) {
        if (!peer.wire.amInterested) peer.wire.interested();
        continue;
      }
      if (peer.inFlightBlocks.size >= MAX_PIPELINED_REQUESTS) continue;
      readyPeers.push(peer);
    }
    if (readyPeers.length === 0) return;

    readyPeers.sort((a, b) => {
      const rateA = a.bytesReceived / Math.max(1, (now - a.connectedAt) / 1000);
      const rateB = b.bytesReceived / Math.max(1, (now - b.connectedAt) / 1000);
      return rateB - rateA;
    });

    for (const peer of readyPeers) {
      if (peer.inFlightBlocks.size >= MAX_PIPELINED_REQUESTS) continue;

      for (const pieceIdx of priorityPieces) {
        if (peer.inFlightBlocks.size >= MAX_PIPELINED_REQUESTS) break;
        if (!peer.wire.peerPieces?.get(pieceIdx)) continue;

        if (!this.pieceWork.has(pieceIdx) && this.pieceWork.size >= 24) continue;
        const work = this.getOrCreatePieceWork(pieceIdx);
        if (work.verifying) continue;

        const isUrgentPiece = urgentSet.has(pieceIdx) || work.blockCount - work.receivedCount <= 4;

        for (let b = 0; b < work.blockCount; b++) {
          if (peer.inFlightBlocks.size >= MAX_PIPELINED_REQUESTS) break;
          if (work.receivedBlocks[b] === 1) continue;

          const existingReqs = work.pendingBlocks.get(b);
          if (existingReqs && existingReqs.length > 0) {
            // Normal blocks: only 1 peer at a time.
            // Urgent playback blocks: hedge with a 2nd peer if the 1st hasn't replied in 1.2s!
            if (!isUrgentPiece) continue;
            if (existingReqs.length >= 2) continue;
            if (existingReqs.some((r) => r.peerKey === peer.key)) continue;
            const oldestAge = now - existingReqs[0]!.sentAt;
            if (oldestAge < HEDGE_AFTER_MS) continue;
          }

          const offset = b * BLOCK_SIZE;
          const length = Math.min(BLOCK_SIZE, work.length - offset);
          const blockKey = `${pieceIdx}:${b}`;

          if (existingReqs) {
            existingReqs.push({ peerKey: peer.key, sentAt: now });
          } else {
            work.pendingBlocks.set(b, [{ peerKey: peer.key, sentAt: now }]);
          }
          peer.inFlightBlocks.add(blockKey);

          peer.wire.request(pieceIdx, offset, length, (err: Error | null, chunk: Uint8Array) => {
            peer.inFlightBlocks.delete(blockKey);
            const curReqs = work.pendingBlocks.get(b);
            if (curReqs) {
              const rem = curReqs.filter((r) => r.peerKey !== peer.key);
              if (rem.length === 0) work.pendingBlocks.delete(b);
              else work.pendingBlocks.set(b, rem);
            }

            if (err || !chunk || this.destroyed || this.verifiedPieces.has(pieceIdx)) {
              return;
            }
            peer.lastActiveAt = Date.now();
            peer.bytesReceived += chunk.byteLength;
            this.recordDownloadBytes(chunk.byteLength);

            if (work.receivedBlocks[b] === 0 && offset + chunk.byteLength <= work.length) {
              work.buffer.set(chunk, offset);
              work.receivedBlocks[b] = 1;
              work.receivedCount++;

              // Cancel any slower hedged duplicate requests for this block
              const dupReqs = work.pendingBlocks.get(b);
              if (dupReqs) {
                for (const dup of dupReqs) {
                  const otherPeer = this.peers.get(dup.peerKey);
                  if (otherPeer) {
                    otherPeer.inFlightBlocks.delete(blockKey);
                    try {
                      otherPeer.wire.cancel(pieceIdx, offset, length);
                    } catch {
                      // ignore
                    }
                  }
                }
                work.pendingBlocks.delete(b);
              }
            }

            if (work.receivedCount >= work.blockCount && !work.verifying) {
              work.verifying = true;
              void this.verifyAndCommitPiece(work);
            } else {
              this.schedulePieces();
            }
          });
        }
      }
    }
  }

  private cachePieceInMemory(pieceIndex: number, bytes: Uint8Array) {
    if (this.pieceMemoryCache.has(pieceIndex)) return;
    this.pieceMemoryCache.set(pieceIndex, bytes);
    this.pieceMemoryBytes += bytes.byteLength;
    while (this.pieceMemoryBytes > MAX_MEMORY_CACHE_BYTES && this.pieceMemoryCache.size > 1) {
      const oldestKey = this.pieceMemoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.pieceMemoryCache.get(oldestKey);
      this.pieceMemoryCache.delete(oldestKey);
      if (evicted) this.pieceMemoryBytes -= evicted.byteLength;
    }
  }

  private async verifyAndCommitPiece(work: PieceWork) {
    if (!this.metadata || !this.deps || this.destroyed) return;
    try {
      const expected = this.metadata.pieces.subarray(work.index * 20, work.index * 20 + 20);
      const actual = await sha1Bytes(work.buffer);
      if (!bytesEqual(expected, actual)) {
        // Hash mismatch — discard and re-request from other peers
        this.pieceWork.delete(work.index);
        this.schedulePieces();
        return;
      }

      // Serve verified bytes from RAM immediately (0ms latency) and persist to disk in parallel
      this.cachePieceInMemory(work.index, work.buffer);
      this.verifiedPieces.add(work.index);
      this.pieceWork.delete(work.index);

      // Wake any HTTP stream readers waiting on this piece right away!
      const waiters = this.pieceWaiters.get(work.index);
      if (waiters) {
        this.pieceWaiters.delete(work.index);
        for (const fn of waiters) fn();
      }
      this.schedulePieces();

      // Persist piece to temp storage so evicted pieces remain seekable later
      const filePath = this.resolvePieceFilePath(work.index);
      const tmpPath = `${filePath}.${Date.now()}.tmp`;
      await this.deps.fsp.writeFile(tmpPath, work.buffer, { mode: 0o600 });
      await this.deps.fsp.rename(tmpPath, filePath);
    } catch {
      this.pieceWork.delete(work.index);
    }
  }

  private async readVerifiedPiece(pieceIndex: number, signal?: AbortSignal): Promise<Uint8Array> {
    this.touch();
    if (this.destroyed) throw new Error("Torrent session closed.");
    if (!this.metadata || !this.deps) throw new Error("Torrent metadata is not ready yet.");

    if (!this.verifiedPieces.has(pieceIndex)) {
      await new Promise<void>((resolve, reject) => {
        if (this.verifiedPieces.has(pieceIndex)) {
          resolve();
          return;
        }
        if (signal?.aborted) {
          reject(new Error("Stream aborted."));
          return;
        }
        const onWake = () => {
          signal?.removeEventListener("abort", onAbort);
          clearTimeout(timer);
          resolve();
        };
        const onAbort = () => {
          clearTimeout(timer);
          this.pieceWaiters.get(pieceIndex)?.delete(onWake);
          reject(new Error("Stream aborted."));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          this.pieceWaiters.get(pieceIndex)?.delete(onWake);
          reject(new Error("Timed out waiting for torrent peers to send video data."));
        }, 65_000);

        signal?.addEventListener("abort", onAbort, { once: true });
        let set = this.pieceWaiters.get(pieceIndex);
        if (!set) {
          set = new Set();
          this.pieceWaiters.set(pieceIndex, set);
        }
        set.add(onWake);
        this.schedulePieces();
      });
    }

    const cached = this.pieceMemoryCache.get(pieceIndex);
    if (cached) return cached;

    const filePath = this.resolvePieceFilePath(pieceIndex);
    const buf = await this.deps.fsp.readFile(filePath);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    this.cachePieceInMemory(pieceIndex, bytes);
    return bytes;
  }

  createFileRangeStream(
    file: TorrentFileInfo,
    start: number,
    end: number,
    signal?: AbortSignal,
    priority: "high" | "low" = "high",
  ): ReadableStream<Uint8Array> {
    this.touch();
    if (!this.metadata) {
      throw new Error("Torrent metadata is not ready yet.");
    }
    const pieceLength = this.metadata.pieceLength;
    const absStart = file.offset + start;
    const absEnd = file.offset + end;
    const firstPiece = Math.floor(absStart / pieceLength);
    const lastPiece = Math.floor(absEnd / pieceLength);

    const fileFirstPiece = Math.floor(file.offset / pieceLength);
    const fileLastPiece = Math.floor((file.offset + Math.max(0, file.length - 1)) / pieceLength);

    const windowId = this.nextWindowId++;
    const critical = [fileFirstPiece];
    if (fileFirstPiece + 1 <= fileLastPiece) critical.push(fileFirstPiece + 1);
    if (fileLastPiece > fileFirstPiece) critical.push(fileLastPiece);

    this.readWindows.set(windowId, {
      id: windowId,
      startPiece: firstPiece,
      endPiece: lastPiece,
      criticalPieces: critical,
      priority,
    });

    if (priority === "high" && file.kind === "video") {
      // Keep pre-buffering sequentially right behind this playback position even after
      // this bounded 206 HTTP chunk finishes!
      const isTailProbe =
        fileLastPiece - fileFirstPiece > 6 && firstPiece >= fileLastPiece - 2 && start > 0;
      if (!isTailProbe) {
        this.lastStreamCursor = {
          nextPiece: firstPiece,
          fileFirstPiece,
          fileLastPiece,
          updatedAt: Date.now(),
        };
      }
    }
    this.schedulePieces();

    let currentPiece = firstPiece;
    let closed = false;

    const releaseWindow = () => {
      closed = true;
      this.readWindows.delete(windowId);
      if (priority === "high" && file.kind === "video" && this.lastStreamCursor) {
        const isTailProbe =
          fileLastPiece - fileFirstPiece > 6 && firstPiece >= fileLastPiece - 2 && start > 0;
        if (!isTailProbe) {
          this.lastStreamCursor.nextPiece = Math.min(fileLastPiece, currentPiece);
          this.lastStreamCursor.updatedAt = Date.now();
        }
        this.schedulePieces();
      }
    };

    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (closed || signal?.aborted || this.destroyed) {
          releaseWindow();
          try {
            controller.close();
          } catch {
            // already closed
          }
          return;
        }
        if (currentPiece > lastPiece) {
          releaseWindow();
          controller.close();
          return;
        }

        // Slide the active window forward as playback progresses
        const win = this.readWindows.get(windowId);
        if (win) win.startPiece = currentPiece;
        if (priority === "high" && file.kind === "video" && this.lastStreamCursor) {
          const isTailProbe =
            fileLastPiece - fileFirstPiece > 6 && firstPiece >= fileLastPiece - 2 && start > 0;
          if (!isTailProbe) {
            this.lastStreamCursor.nextPiece = currentPiece;
            this.lastStreamCursor.updatedAt = Date.now();
          }
        }

        try {
          const pieceBytes = await this.readVerifiedPiece(currentPiece, signal);
          if (closed || signal?.aborted) {
            releaseWindow();
            return;
          }
          const pieceAbsStart = currentPiece * pieceLength;
          const sliceStart = currentPiece === firstPiece ? absStart - pieceAbsStart : 0;
          const sliceEnd =
            currentPiece === lastPiece ? absEnd - pieceAbsStart + 1 : pieceBytes.byteLength;
          const chunk = pieceBytes.subarray(
            Math.max(0, sliceStart),
            Math.min(pieceBytes.byteLength, sliceEnd),
          );
          currentPiece++;
          if (chunk.byteLength > 0) {
            controller.enqueue(chunk);
          }
          if (currentPiece > lastPiece) {
            releaseWindow();
            controller.close();
          }
        } catch (err) {
          releaseWindow();
          if (!signal?.aborted) {
            controller.error(err);
          } else {
            try {
              controller.close();
            } catch {
              // ignore
            }
          }
        }
      },
      cancel: () => {
        releaseWindow();
      },
    });
  }

  async readWholeSmallFileUtf8(file: TorrentFileInfo, signal?: AbortSignal): Promise<string> {
    if (file.length > 5 * 1024 * 1024) {
      throw new Error("Subtitle file is too large.");
    }
    if (file.webSeedUrl) {
      const validated = await assertPublicVideoUrl(file.webSeedUrl);
      const res = await safePublicFetch(validated, {
        headers: { "user-agent": DEFAULT_BROWSER_UA },
        ...(signal ? { signal } : {}),
      });
      if (res.ok) return await res.text();
    }
    const stream = this.createFileRangeStream(file, 0, Math.max(0, file.length - 1), signal, "low");
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(merged);
  }

  getSnapshot(transcodeAvailable: boolean): TorrentSessionSnapshot {
    const files = this.metadata?.files ?? [];
    const pieceCount = this.metadata?.pieceCount ?? 0;
    const downloadedPieces = this.verifiedPieces.size;
    const progress =
      pieceCount > 0 ? Math.min(100, Math.round((downloadedPieces / pieceCount) * 1000) / 10) : 0;

    return {
      infoHash: this.infoHash,
      name: this.name,
      status: this.status,
      mode: this.mode,
      totalSize: this.metadata?.totalSize ?? 0,
      pieceLength: this.metadata?.pieceLength ?? 0,
      pieceCount,
      downloadedPieces,
      progress,
      downloadSpeedBps: this.getDownloadSpeedBps(),
      peersConnected: this.peers.size,
      peersUnchoked: this.getUnchokedPeerCount(),
      peersKnown: this.knownPeers.size,
      files,
      videoCount: files.filter((f) => f.kind === "video").length,
      subtitleCount: files.filter((f) => f.kind === "subtitle").length,
      trackersCount: this.trackers.length,
      transcodeAvailable,
      ...(this.notice ? { notice: this.notice } : {}),
      ...(this.error ? { error: this.error } : {}),
      updatedAt: Date.now(),
    };
  }

  async destroy() {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.activeDht && this.dhtHandler) {
      try {
        this.activeDht.removeListener("peer", this.dhtHandler);
      } catch {
        // ignore
      }
      this.dhtHandler = null;
    }

    for (const sock of this.pendingDials.values()) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.pendingDials.clear();

    for (const peer of this.peers.values()) {
      try {
        peer.socket.destroy();
      } catch {
        // ignore
      }
      try {
        peer.wire.destroy();
      } catch {
        // ignore
      }
    }
    this.peers.clear();
    this.pieceWork.clear();
    this.pieceMemoryCache.clear();
    this.pieceMemoryBytes = 0;
    this.readWindows.clear();
    this.notifyMetadataWaiters();

    for (const waiters of this.pieceWaiters.values()) {
      for (const fn of waiters) fn();
    }
    this.pieceWaiters.clear();

    if (this.deps && this.tmpDir) {
      await this.deps.fsp.rm(this.tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// ── Global Session Registry (Survives Vite Dev Module Reloads) ───────────────

const globalStore = globalThis as {
  __scTorrentSessions?: Map<string, TorrentSession>;
};

function getSessionMap(): Map<string, TorrentSession> {
  if (!globalStore.__scTorrentSessions) {
    globalStore.__scTorrentSessions = new Map();
  }
  return globalStore.__scTorrentSessions;
}

function sweepIdleSessions() {
  const map = getSessionMap();
  const now = Date.now();
  for (const [hash, session] of map) {
    if (now - session.lastActivityAt > SESSION_IDLE_TTL_MS) {
      map.delete(hash);
      void session.destroy();
    }
  }
  while (map.size > MAX_ACTIVE_SESSIONS) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [hash, session] of map) {
      if (session.lastActivityAt < oldestTime) {
        oldestTime = session.lastActivityAt;
        oldestKey = hash;
      }
    }
    if (!oldestKey) break;
    const evicted = map.get(oldestKey);
    map.delete(oldestKey);
    void evicted?.destroy();
  }
}

export async function addMagnetOrTorrent(params: {
  magnet?: string;
  torrentBase64?: string;
}): Promise<TorrentSessionSnapshot> {
  sweepIdleSessions();
  const map = getSessionMap();
  const transcodeAvailable = await isTorrentTranscodeAvailable();

  if (params.torrentBase64?.trim()) {
    const cleanB64 = params.torrentBase64.trim().replace(/^data:[^;]+;base64,/, "");
    if (cleanB64.length > 11 * 1024 * 1024) {
      throw new Error("Torrent file is too large (max 8 MB).");
    }
    const rawBin = atob(cleanB64);
    const bytes = new Uint8Array(rawBin.length);
    for (let i = 0; i < rawBin.length; i++) bytes[i] = rawBin.charCodeAt(i);

    const parsedMeta = await parseTorrentMetadata(bytes);
    const existing = map.get(parsedMeta.infoHash);
    if (existing) {
      existing.touch();
      return existing.getSnapshot(transcodeAvailable);
    }

    const session = new TorrentSession({
      infoHash: parsedMeta.infoHash,
      name: parsedMeta.name,
      trackers: parsedMeta.trackers,
      webSeeds: parsedMeta.webSeeds,
      initialMetadata: parsedMeta,
    });
    map.set(parsedMeta.infoHash, session);
    sweepIdleSessions();
    await session.start();
    return session.getSnapshot(transcodeAvailable);
  }

  if (!params.magnet?.trim()) {
    throw new Error("Paste a magnet:? link or upload a .torrent file.");
  }

  const parsed = parseMagnetUri(params.magnet);
  const existing = map.get(parsed.infoHash);
  if (existing) {
    existing.touch();
    return existing.getSnapshot(transcodeAvailable);
  }

  const session = new TorrentSession({
    infoHash: parsed.infoHash,
    ...(parsed.name ? { name: parsed.name } : {}),
    trackers: parsed.trackers,
    webSeeds: parsed.webSeeds,
  });
  map.set(parsed.infoHash, session);
  sweepIdleSessions();

  await session.start(parsed.exactSource);
  // Wait briefly (up to 4s) for fast HTTP cache or quick P2P metadata so common
  // magnets appear with their full file list on the very first response!
  await session.waitForMetadata(4_000);
  return session.getSnapshot(transcodeAvailable);
}

export async function getTorrentSnapshot(
  infoHashRaw: string,
): Promise<TorrentSessionSnapshot | null> {
  const hash = infoHashRaw.trim().toLowerCase();
  if (!isValidInfoHash(hash)) return null;
  const session = getSessionMap().get(hash);
  if (!session) return null;
  session.touch();
  const transcodeAvailable = await isTorrentTranscodeAvailable();
  return session.getSnapshot(transcodeAvailable);
}

export async function removeTorrentSession(infoHashRaw: string): Promise<boolean> {
  const hash = infoHashRaw.trim().toLowerCase();
  if (!isValidInfoHash(hash)) return false;
  const map = getSessionMap();
  const session = map.get(hash);
  if (!session) return false;
  map.delete(hash);
  await session.destroy();
  return true;
}

export function getTorrentFile(
  infoHashRaw: string,
  fileIndex: number,
): { session: TorrentSession; file: TorrentFileInfo } | null {
  const hash = infoHashRaw.trim().toLowerCase();
  if (!isValidInfoHash(hash)) return null;
  const session = getSessionMap().get(hash);
  if (!session || !session.metadata) return null;
  if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= session.metadata.files.length) {
    return null;
  }
  const file = session.metadata.files[fileIndex];
  if (!file) return null;
  session.touch();
  return { session, file };
}

export async function getTorrentSubtitleVtt(
  infoHashRaw: string,
  fileIndex: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const found = getTorrentFile(infoHashRaw, fileIndex);
  if (!found || found.file.kind !== "subtitle") return null;
  const text = await found.session.readWholeSmallFileUtf8(found.file, signal);
  return srtToWebVtt(text);
}

/**
 * Streams a torrent video file via live FFmpeg compatibility transcode into a
 * browser-universal fragmented MP4 (H.264 + AAC) for MKV/AVI/AC3/DTS/HEVC files.
 *
 * Uses an ephemeral loopback-only HTTP 206 Range bridge (127.0.0.1:0 + random token)
 * so FFmpeg can seek directly to MP4 `moov` atoms or Matroska Cues in milliseconds.
 */
async function startEphemeralFileBridge(
  deps: NodeDeps,
  session: TorrentSession,
  file: TorrentFileInfo,
): Promise<{
  inputUrl: string;
  close: () => void;
}> {
  const tokenBytes = new Uint8Array(24);
  crypto.getRandomValues(tokenBytes);
  const secretPath = `/tor-${Array.from(tokenBytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;

  const bridgeAborts = new Set<AbortController>();
  const bridgeServer = deps.http.createServer((req, res) => {
    if (req.url !== secretPath || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404);
      res.end();
      return;
    }

    const reqAbort = new AbortController();
    bridgeAborts.add(reqAbort);
    const cleanupReq = () => {
      bridgeAborts.delete(reqAbort);
      reqAbort.abort();
    };
    req.on("close", cleanupReq);
    res.on("close", cleanupReq);

    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
    let start = 0;
    let end = Math.max(0, file.length - 1);
    let isPartial = false;

    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (m && file.length > 0) {
      const sStr = m[1] ?? "";
      const eStr = m[2] ?? "";
      if (sStr) {
        start = Math.min(file.length - 1, Number(sStr));
        end = eStr ? Math.min(file.length - 1, Number(eStr)) : file.length - 1;
        isPartial = true;
      } else if (eStr) {
        const suffix = Number(eStr);
        start = Math.max(0, file.length - suffix);
        end = file.length - 1;
        isPartial = true;
      }
    }

    const chunkLen = Math.max(0, end - start + 1);
    const headers: Record<string, string | number> = {
      "content-type": file.mimeType,
      "accept-ranges": "bytes",
      "content-length": chunkLen,
    };
    if (isPartial) {
      headers["content-range"] = `bytes ${start}-${end}/${file.length}`;
    }

    res.writeHead(isPartial ? 206 : 200, headers);
    if (req.method === "HEAD" || chunkLen === 0) {
      res.end();
      return;
    }

    void (async () => {
      try {
        let src: ReadableStream<Uint8Array>;
        if (file.webSeedUrl) {
          const validated = await assertPublicVideoUrl(file.webSeedUrl);
          const up = await safePublicFetch(validated, {
            headers: {
              "user-agent": DEFAULT_BROWSER_UA,
              range: `bytes=${start}-${end}`,
            },
            signal: reqAbort.signal,
          });
          if (!up.ok && up.status !== 206) {
            src = session.createFileRangeStream(file, start, end, reqAbort.signal);
          } else if (up.body) {
            src = up.body;
          } else {
            src = session.createFileRangeStream(file, start, end, reqAbort.signal);
          }
        } else {
          src = session.createFileRangeStream(file, start, end, reqAbort.signal);
        }

        const reader = src.getReader();
        try {
          for (;;) {
            if (reqAbort.signal.aborted || res.destroyed) break;
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const ok = res.write(value);
              if (!ok) {
                await new Promise<void>((resolve) => {
                  res.once("drain", resolve);
                  res.once("close", resolve);
                });
              }
            }
          }
        } finally {
          reader.releaseLock();
          if (!res.writableEnded) res.end();
        }
      } catch {
        if (!res.writableEnded) res.destroy();
      }
    })();
  });

  const bridgePort = await new Promise<number>((resolve, reject) => {
    bridgeServer.once("error", reject);
    bridgeServer.listen(0, "127.0.0.1", () => {
      const addr = bridgeServer.address();
      if (addr && typeof addr === "object") {
        resolve(addr.port);
      } else {
        reject(new Error("Could not bind local FFmpeg bridge."));
      }
    });
  });

  return {
    inputUrl: `http://127.0.0.1:${bridgePort}${secretPath}`,
    close: () => {
      for (const ac of bridgeAborts) ac.abort();
      bridgeAborts.clear();
      try {
        bridgeServer.close();
      } catch {
        // ignore
      }
    },
  };
}

export type { TorrentAudioTrack, TorrentMediaProbe };

const EMPTY_MEDIA_PROBE: TorrentMediaProbe = {
  durationSec: null,
  videoCodec: null,
  audioCodec: null,
  width: null,
  height: null,
  audioTracks: [],
};

/**
 * Probes exact duration, codecs, and all audio streams of a torrent video file via ffprobe
 * over the ephemeral loopback Range bridge so remuxed/transcoded streams still display full
 * seek timelines and allow multi-audio track selection.
 */
export async function probeTorrentFileMedia(
  session: TorrentSession,
  file: TorrentFileInfo,
  signal?: AbortSignal,
): Promise<TorrentMediaProbe> {
  const deps = await loadNodeTorrentDeps();
  if (!deps || !(await isTorrentTranscodeAvailable())) {
    return EMPTY_MEDIA_PROBE;
  }

  const bridge = await startEphemeralFileBridge(deps, session, file);
  try {
    const stdout = await new Promise<string>((resolve) => {
      const child = deps.childProcess.spawn(
        "ffprobe",
        [
          "-v",
          "error",
          "-print_format",
          "json",
          "-show_format",
          "-show_streams",
          "-analyzeduration",
          "2000000",
          "-probesize",
          "2000000",
          bridge.inputUrl,
        ],
        { shell: false, stdio: ["ignore", "pipe", "ignore"] },
      );

      let out = "";
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve(out);
      }, 9_000);

      const onAbort = () => {
        clearTimeout(timer);
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve("");
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        if (out.length < 256 * 1024) out += chunk.toString("utf8");
      });
      child.on("error", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve("");
      });
      child.on("close", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(out);
      });
    });

    if (!stdout.trim()) {
      return EMPTY_MEDIA_PROBE;
    }
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        channels?: number;
        disposition?: { default?: number };
        tags?: Record<string, string>;
      }>;
    };
    const durNum = Number(parsed.format?.duration);
    const vStream = parsed.streams?.find((s) => s.codec_type === "video");
    const audioStreams = parsed.streams?.filter((s) => s.codec_type === "audio") ?? [];
    const audioTracks: TorrentAudioTrack[] = audioStreams.map((s, audioIdx) => {
      const tags = s.tags ?? {};
      const langRaw = (tags["language"] ?? tags["LANGUAGE"] ?? "").trim();
      const titleRaw = (tags["title"] ?? tags["TITLE"] ?? "").trim();
      return {
        index: audioIdx,
        codec: s.codec_name ?? null,
        language: langRaw && langRaw.toLowerCase() !== "und" ? langRaw : null,
        title: titleRaw || null,
        channels: typeof s.channels === "number" && s.channels > 0 ? s.channels : null,
        isDefault: Boolean(s.disposition?.default === 1),
      };
    });
    const firstAudio = audioStreams[0];
    return {
      durationSec: Number.isFinite(durNum) && durNum > 0 ? durNum : null,
      videoCodec: vStream?.codec_name ?? null,
      audioCodec: firstAudio?.codec_name ?? null,
      width: typeof vStream?.width === "number" ? vStream.width : null,
      height: typeof vStream?.height === "number" ? vStream.height : null,
      audioTracks,
    };
  } catch {
    return EMPTY_MEDIA_PROBE;
  } finally {
    bridge.close();
  }
}

export async function createTorrentTranscodeStream(
  session: TorrentSession,
  file: TorrentFileInfo,
  signal?: AbortSignal,
  mode: "remux" | "transcode" = "transcode",
  startSeconds = 0,
  audioIndex = 0,
): Promise<ReadableStream<Uint8Array>> {
  const deps = await loadNodeTorrentDeps();
  if (!deps || !(await isTorrentTranscodeAvailable())) {
    throw new Error("Live compatibility streaming requires FFmpeg on the server.");
  }

  const bridge = await startEphemeralFileBridge(deps, session, file);

  const safeStart =
    Number.isFinite(startSeconds) && startSeconds > 0 && startSeconds < 86_400
      ? Math.floor(startSeconds * 100) / 100
      : 0;
  const safeAudioIndex =
    Number.isInteger(audioIndex) && audioIndex >= 0 && audioIndex < 64 ? audioIndex : 0;
  const seekArgs = safeStart > 0 ? ["-ss", String(safeStart)] : [];

  // "remux" copies the video stream directly (0% video CPU, <300ms startup) while converting
  // the chosen audio track (0:a:<index>) to browser-universal stereo AAC.
  const videoArgs =
    mode === "remux"
      ? ["-c:v", "copy"]
      : [
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-tune",
          "zerolatency",
          "-crf",
          "24",
          "-pix_fmt",
          "yuv420p",
        ];

  const child = deps.childProcess.spawn(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-analyzeduration",
      "1000000",
      "-probesize",
      "1000000",
      "-seekable",
      "1",
      ...seekArgs,
      "-i",
      bridge.inputUrl,
      "-map",
      "0:v:0",
      "-map",
      `0:a:${safeAudioIndex}?`,
      ...videoArgs,
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ac",
      "2",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof",
      "-f",
      "mp4",
      "pipe:1",
    ],
    { shell: false, stdio: ["ignore", "pipe", "ignore"] },
  );

  let closed = false;
  const killAll = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", killAll);
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    bridge.close();
  };

  signal?.addEventListener("abort", killAll, { once: true });

  return new ReadableStream<Uint8Array>({
    start(controller) {
      child.stdout?.on("data", (chunk: Buffer) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch {
          killAll();
        }
      });
      child.stdout?.on("end", () => {
        if (!closed) {
          closed = true;
          signal?.removeEventListener("abort", killAll);
          bridge.close();
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      });
      child.on("error", (err) => {
        if (!closed) {
          killAll();
          try {
            controller.error(err);
          } catch {
            // ignore
          }
        }
      });
    },
    cancel() {
      killAll();
    },
  });
}

export { assertPublicVideoUrl, DEFAULT_BROWSER_UA, safePublicFetch };

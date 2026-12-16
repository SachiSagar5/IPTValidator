import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import {
  Bookmark,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  Download,
  FileText,
  FileUp,
  Filter,
  FolderKanban,
  Globe,
  Hourglass,
  KeyRound,
  Link2,
  ListVideo,
  Magnet,
  PlayCircle,
  Radio,
  Router,
  ScanLine,
  ShieldCheck,
  Sparkles,
  TextCursorInput,
  Tv,
  Upload,
  XCircle,
} from "lucide-react";

import { ChannelPlayer, type StalkerProxyAuth } from "@/components/ChannelPlayer";
import { PlaylistManager } from "@/components/PlaylistManager";
import { TorrentPlayer } from "@/components/TorrentPlayer";
import { VideoDownloader } from "@/components/VideoDownloader";
import { VodSection } from "@/components/VodSection";
import { Badge, Button, Input, Panel, Spinner, Textarea } from "@/components/ui/primitives";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  buildM3U,
  classifyChannels,
  isValidHttpUrl,
  parseM3U,
  parseUrlList,
  type Channel,
  type ParseIssue,
} from "@/lib/m3u";
import { checkChannels, fetchPlaylist, type ChannelCheck } from "@/lib/m3u.functions";
import {
  deletePlaylist,
  listPlaylists,
  renamePlaylist,
  savePlaylist,
  type SavedPlaylist,
} from "@/lib/playlist.functions";
import { deleteDraft, listDrafts, saveDraft, type Draft } from "@/lib/draft.functions";
import {
  checkStalkerAccount,
  checkXtreamAccount,
  fetchStalkerSeriesEpisodes,
  fetchStalkerVod,
  fetchXtreamSeriesEpisodes,
  fetchXtreamVod,
  loginStalker,
  loginXtream,
  resolveStalkerStream,
  type SeriesItem,
  type SeriesSeason,
  type VodItem,
} from "@/lib/panel.functions";
import {
  deriveStalkerDeviceIdsFromMac,
  normalizeStalkerMacAddress,
  unpackStalkerChannels,
} from "@/lib/stalker";
import {
  copyToClipboard,
  downloadFile,
  readLegacyLocalPlaylists,
  safeFileName,
} from "@/lib/playlist-store";
import { PENDING_XTREAM_KEY } from "@/lib/accounts";
import {
  credentialKey,
  detectCredential,
  detectCredentials,
  describeCredential,
} from "@/lib/autodetect";
import type { DetectedCredential } from "@/lib/autodetect";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

const TITLE = "StreamCheck, IPTV M3U Validator and Playlist Builder";
const DESCRIPTION =
  "Validate M3U IPTV playlists channel by channel, import links or files, then save and export clean playlists with your own name.";

/** Per-type icon + accent tone used by the Auto Detect results table. */
const CREDENTIAL_META: Record<
  DetectedCredential["type"],
  { Icon: typeof KeyRound; tone: "accent" | "primary" | "success" }
> = {
  xtream: { Icon: KeyRound, tone: "accent" },
  stalker: { Icon: Router, tone: "primary" },
  m3u: { Icon: ListVideo, tone: "success" },
};

type CredState = "checking" | "valid" | "invalid";
type CredStatus = { state: CredState; message?: string };

const AUTO_PAGE_SIZE = 20;

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: TITLE },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESCRIPTION },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Dashboard,
});
type SourceEntry = { id: string; label: string; channels: number; errors: number; note?: string };

type Mode = "quick" | "deep";

type ProviderCreds =
  | { type: "xtream"; server: string; username: string; password: string }
  | {
      type: "stalker";
      server: string;
      mac: string;
      token?: string;
      isFullStalkerPortal?: boolean;
      serialNumber?: string;
      deviceId1?: string;
      deviceId2?: string;
      username?: string;
      password?: string;
    };

function providerMeta(creds: ProviderCreds): Record<string, string> {
  if (creds.type === "xtream") {
    return {
      provider: "xtream",
      server: creds.server,
      username: creds.username,
      password: creds.password,
    };
  }
  return {
    provider: "stalker",
    server: creds.server,
    mac: creds.mac,
    ...(creds.serialNumber ? { serialNumber: creds.serialNumber } : {}),
    ...(creds.deviceId1 ? { deviceId1: creds.deviceId1 } : {}),
    ...(creds.deviceId2 ? { deviceId2: creds.deviceId2 } : {}),
  };
}
type StatusFilter = "all" | "ok" | "dead" | "expired" | "unchecked";

const BATCH = 40;
const CHANNEL_PAGE_SIZE = 100;

function Dashboard() {
  const fetchRemote = useServerFn(fetchPlaylist);
  const runChecks = useServerFn(checkChannels);
  const listSaved = useServerFn(listPlaylists);
  const saveSaved = useServerFn(savePlaylist);
  const deleteSaved = useServerFn(deletePlaylist);
  const renameSaved = useServerFn(renamePlaylist);
  const listDraftFns = useServerFn(listDrafts);
  const saveDraftFns = useServerFn(saveDraft);
  const deleteDraftFns = useServerFn(deleteDraft);
  const xtreamLogin = useServerFn(loginXtream);
  const xtreamCheck = useServerFn(checkXtreamAccount);
  const stalkerLogin = useServerFn(loginStalker);
  const stalkerCheck = useServerFn(checkStalkerAccount);
  const stalkerResolveStream = useServerFn(resolveStalkerStream);
  const xtreamVod = useServerFn(fetchXtreamVod);
  const stalkerVod = useServerFn(fetchStalkerVod);
  const xtreamSeriesEpisodes = useServerFn(fetchXtreamSeriesEpisodes);
  const stalkerSeriesEpisodes = useServerFn(fetchStalkerSeriesEpisodes);

  const [channels, setChannels] = useState<Channel[]>([]);
  const [issues, setIssues] = useState<ParseIssue[]>([]);
  const [sources, setSources] = useState<SourceEntry[]>([]);
  const [checks, setChecks] = useState<Record<string, ChannelCheck>>({});
  const [mode, setMode] = useState<Mode>("quick");
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [search, setSearch] = useState("");
  const [singleUrl, setSingleUrl] = useState("");
  const [bulkUrls, setBulkUrls] = useState("");
  const [playlistName, setPlaylistName] = useState("");
  const [workingOnly, setWorkingOnly] = useState(false);
  const [managerResetKey, setManagerResetKey] = useState(0);
  const [saved, setSaved] = useState<SavedPlaylist[]>([]);
  const [playing, setPlaying] = useState<Channel | null>(null);
  const [playingProxy, setPlayingProxy] = useState<StalkerProxyAuth | null>(null);
  const [groupExportBusy, setGroupExportBusy] = useState(false);
  const [groupExportOpen, setGroupExportOpen] = useState(true);
  const [savePlaylistOpen, setSavePlaylistOpen] = useState(true);
  const [savedPlaylistsOpen, setSavedPlaylistsOpen] = useState(true);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [draftBusy, setDraftBusy] = useState(false);
  const [sourceTab, setSourceTab] = useState<
    "m3u" | "xtream" | "stalker" | "auto" | "manage" | "downloader" | "torrent"
  >("m3u");
  const [autoDetectText, setAutoDetectText] = useState("");
  const [detectedList, setDetectedList] = useState<DetectedCredential[]>([]);
  const [credStatus, setCredStatus] = useState<Record<string, CredStatus>>({});
  const [markedKeys, setMarkedKeys] = useState<Record<string, boolean>>({});
  const [autoPage, setAutoPage] = useState(1);
  const [validatingAll, setValidatingAll] = useState(false);
  const [autoProgress, setAutoProgress] = useState<{ done: number; total: number } | null>(null);
  const [autoWorkingOnly, setAutoWorkingOnly] = useState(false);
  const [autoDrag, setAutoDrag] = useState(false);
  const autoFileRef = useRef<HTMLInputElement>(null);
  const [channelPage, setChannelPage] = useState(1);
  const [xtreamServer, setXtreamServer] = useState("");
  const [xtreamUser, setXtreamUser] = useState("");
  const [xtreamPass, setXtreamPass] = useState("");
  const [stalkerServer, setStalkerServer] = useState("");
  const [stalkerMac, setStalkerMac] = useState("");
  const [stalkerSerial, setStalkerSerial] = useState("");
  const [stalkerDeviceId1, setStalkerDeviceId1] = useState("");
  const [stalkerDeviceId2, setStalkerDeviceId2] = useState("");
  const [stalkerUsername, setStalkerUsername] = useState("");
  const [stalkerPassword, setStalkerPassword] = useState("");
  const [movies, setMovies] = useState<VodItem[]>([]);
  const [series, setSeries] = useState<SeriesItem[]>([]);
  const [providerCreds, setProviderCreds] = useState<ProviderCreds | null>(null);
  const cancelRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const sourcesRef = useRef<HTMLDivElement>(null);
  const [playerHeight, setPlayerHeight] = useState(0);

  useEffect(() => {
    if (playing) playerRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [playing]);

  useEffect(() => {
    const el = playerRef.current;
    if (!el) return;
    const update = () => setPlayerHeight(el.offsetHeight);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [playing]);

  useEffect(() => {
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem(PENDING_XTREAM_KEY);
      sessionStorage.removeItem(PENDING_XTREAM_KEY);
    } catch {
      // storage unavailable — nothing to load
    }
    if (!raw) return;
    try {
      const creds = JSON.parse(raw) as { server?: string; username?: string; password?: string };
      if (!creds.server || !creds.username || !creds.password) return;
      setSourceTab("xtream");
      setXtreamServer(creds.server);
      setXtreamUser(creds.username);
      setXtreamPass(creds.password);
      notify("ok", "Account loaded — connecting to Xtream Codes…");
      scrollToSources();
      void runXtream(creds.server, creds.username, creds.password, true);
    } catch {
      // ignore a malformed payload
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const notify = useCallback((tone: "ok" | "error", text: string) => {
    if (tone === "ok") toast.success(text);
    else toast.error(text);
  }, []);

  // Show a loading toast whenever a long-running operation is in progress.
  useEffect(() => {
    if (!busy) return;
    const id = toast.loading("Working…", {
      description: "This may take a moment.",
      duration: Infinity,
    });
    return () => {
      toast.dismiss(id);
    };
  }, [busy]);

  const loadSaved = useCallback(async () => {
    try {
      const playlists = await listSaved();
      const entries = Array.isArray(playlists) ? playlists : [];
      setSaved(entries);
      return entries;
    } catch {
      notify("error", "Could not load saved playlists.");
      setSaved([]);
      return [];
    }
  }, [listSaved, notify]);

  useEffect(() => {
    void (async () => {
      const existing = await loadSaved();
      if (existing.length > 0) return;
      const legacy = readLegacyLocalPlaylists();
      if (legacy.length === 0) return;
      for (const p of legacy) {
        try {
          await saveSaved({
            data: {
              name: p.name,
              channels: p.channels,
              ...(p.source ? { source: p.source } : {}),
            },
          });
        } catch {
          // skip entries that fail to migrate
        }
      }
      await loadSaved();
      notify("ok", `Migrated ${legacy.length} playlists from this browser into db.json.`);
    })();
  }, [loadSaved, notify, saveSaved]);

  const loadDrafts = useCallback(async () => {
    try {
      const list = await listDraftFns();
      setDrafts(Array.isArray(list) ? list : []);
    } catch {
      notify("error", "Could not load drafts.");
      setDrafts([]);
    }
  }, [listDraftFns, notify]);

  useEffect(() => {
    void loadDrafts();
  }, [loadDrafts]);

  const ingest = useCallback((text: string, label: string) => {
    const parsed = parseM3U(text);
    const errors = parsed.issues.filter((i) => i.severity === "error").length;
    const { movies: parsedMovies, series: parsedSeries } = classifyChannels(parsed.channels);
    const stamp = Date.now();
    const tagged: Channel[] = parsed.channels.map((c, i) => ({
      ...c,
      id: `${label}-${stamp}-${i}`,
      kind: /\/series\//i.test(c.url)
        ? "series"
        : /\/movie\//i.test(c.url)
          ? "movie"
          : (c.kind ?? "live"),
    }));
    setChannels((prev) => {
      if (prev.length === 0) return tagged;
      const existing = new Set(prev.map((c) => `${c.name}|${c.url}`));
      const fresh = tagged.filter((c) => !existing.has(`${c.name}|${c.url}`));
      return [...prev, ...fresh];
    });
    setMovies((prev) => {
      const seen = new Set(prev.map((m) => m.url));
      return [...prev, ...parsedMovies.filter((m) => !seen.has(m.url))];
    });
    setSeries((prev) => {
      const seen = new Set(prev.map((s) => s.name.toLowerCase()));
      return [...prev, ...parsedSeries.filter((s) => !seen.has(s.name.toLowerCase()))];
    });
    setIssues((prev) => [
      ...prev,
      ...parsed.issues.map((i) => ({ ...i, message: `${label}: ${i.message}` })),
    ]);
    setSources((prev) => [
      ...prev,
      { id: `${label}-${stamp}`, label, channels: parsed.channels.length, errors },
    ]);
    return parsed;
  }, []);

  async function addSingleUrl(url: string) {
    if (!isValidHttpUrl(url)) {
      notify("error", "Enter a full link starting with http:// or https://");
      return;
    }
    setBusy(true);
    try {
      const res = await fetchRemote({ data: { url } });
      const parsed = ingest(res.text, new URL(res.finalUrl).hostname);
      notify(
        "ok",
        `Loaded ${parsed.channels.length} channels from ${new URL(res.finalUrl).hostname}.`,
      );
    } catch (e) {
      notify("error", e instanceof Error ? e.message : "Could not load that link.");
    } finally {
      setBusy(false);
    }
  }

  async function addBulkUrls() {
    const urls = parseUrlList(bulkUrls);
    if (urls.length === 0) {
      notify("error", "Paste one playlist link per line.");
      return;
    }
    setBusy(true);
    let loaded = 0;
    for (const url of urls) {
      try {
        const res = await fetchRemote({ data: { url } });
        ingest(res.text, new URL(res.finalUrl).hostname);
        loaded++;
      } catch (e) {
        setSources((prev) => [
          ...prev,
          {
            id: `${url}-${Date.now()}`,
            label: url.slice(0, 48),
            channels: 0,
            errors: 1,
            note: e instanceof Error ? e.message : "failed",
          },
        ]);
      }
    }
    setBusy(false);
    setBulkUrls("");
    notify(loaded ? "ok" : "error", `${loaded} of ${urls.length} links loaded.`);
  }

  async function handleFiles(files: FileList | null) {
    if (!files?.length) return;
    for (const file of Array.from(files)) {
      const text = await file.text();
      if (/\.(m3u|m3u8)$/i.test(file.name) || text.trimStart().startsWith("#EXTM3U")) {
        ingest(text, file.name);
      } else {
        const urls = parseUrlList(text);
        if (urls.length === 0) {
          notify("error", `${file.name} has no playlist links or channels.`);
          continue;
        }
        setBulkUrls((prev) => (prev ? `${prev}\n${urls.join("\n")}` : urls.join("\n")));
        notify(
          "ok",
          `${urls.length} links from ${file.name} added below — press "Fetch all links".`,
        );
      }
    }
    if (fileRef.current) fileRef.current.value = "";
  }

  async function runXtream(server: string, username: string, password: string, replace: boolean) {
    setBusy(true);
    try {
      const res = await xtreamLogin({ data: { server, username, password } });
      const parsedChannels: Channel[] = res.compactChannels.map((row, i) => {
        const [id, name, url, groupIdx, logo, tvgId] = row;
        const group = groupIdx >= 0 ? res.groups[groupIdx] : undefined;
        return {
          id: id || `xtream-${i}`,
          name,
          url,
          kind: "live" as const,
          ...(group ? { group } : {}),
          ...(logo ? { logo } : {}),
          ...(tvgId ? { tvgId } : {}),
        };
      });
      setChannels((prev) => {
        if (replace || prev.length === 0) return parsedChannels;
        const seen = new Set(prev.map((c) => `${c.name}|${c.url}`));
        return [...prev, ...parsedChannels.filter((c) => !seen.has(`${c.name}|${c.url}`))];
      });
      const source = {
        id: `xtream-${Date.now()}`,
        label: `Xtream · ${new URL(res.finalUrl).hostname}`,
        channels: parsedChannels.length,
        errors: 0,
      };
      setSources((prev) => (replace ? [source] : [...prev, source]));
      setProviderCreds({ type: "xtream", server: res.finalUrl, username, password });
      notify("ok", `Loaded ${res.count} channels from Xtream Codes.`);
      setBusy(false);
      // Fetch optional VOD & Series in the background so live channels are immediately usable.
      void xtreamVod({ data: { server, username, password } })
        .then((vod) => {
          setMovies(vod.movies);
          setSeries(vod.series);
        })
        .catch(() => {
          // VOD/series are optional — live channels still work without them.
        });
    } catch (e) {
      setBusy(false);
      notify("error", e instanceof Error ? e.message : "Xtream login failed.");
    }
  }

  async function handleXtreamLogin() {
    if (!xtreamServer.trim() || !xtreamUser.trim() || !xtreamPass.trim()) {
      notify("error", "Server, username, and password are required.");
      return;
    }
    void runXtream(xtreamServer, xtreamUser, xtreamPass, false);
  }

  async function runStalker(
    server: string,
    mac: string,
    replace: boolean,
    identity?: {
      serialNumber?: string;
      deviceId1?: string;
      deviceId2?: string;
      username?: string;
      password?: string;
    },
  ) {
    const normalizedMac = normalizeStalkerMacAddress(mac);
    if (!normalizedMac) {
      notify("error", "Enter a valid MAC address (e.g. 00:1A:79:XX:XX:XX).");
      return;
    }
    setBusy(true);
    const serialNumber = (identity?.serialNumber ?? "").trim();
    const deviceId1 = (identity?.deviceId1 ?? "").trim();
    const deviceId2 = (identity?.deviceId2 ?? "").trim();
    const username = (identity?.username ?? "").trim();
    const password = identity?.password ?? "";
    const cleanIdentity = {
      ...(serialNumber ? { serialNumber } : {}),
      ...(deviceId1 ? { deviceId1 } : {}),
      ...(deviceId2 ? { deviceId2 } : {}),
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
    };
    try {
      const res = await stalkerLogin({
        data: {
          server,
          mac: normalizedMac,
          ...cleanIdentity,
        },
      });
      const unpacked = unpackStalkerChannels(res.groups, res.compactChannels);
      const stalkerChannels: Channel[] = unpacked.map((ch, i) => ({
        id: `stalker-${ch.id || i}-${i}`,
        name: ch.name,
        url: ch.url,
        kind: "live" as const,
        ...(ch.group ? { group: ch.group } : {}),
        ...(ch.logo ? { logo: ch.logo } : {}),
        ...(ch.tvgId ? { tvgId: ch.tvgId } : {}),
        stalkerCmd: ch.cmd,
        stalkerType: "itv" as const,
        requiresCreateLink: Boolean(ch.requiresCreateLink),
      }));

      setChannels((prev) => {
        if (replace || prev.length === 0) return stalkerChannels;
        const seen = new Set(prev.map((c) => `${c.id}|${c.url}`));
        return [...prev, ...stalkerChannels.filter((c) => !seen.has(`${c.id}|${c.url}`))];
      });
      const source = {
        id: `stalker-${Date.now()}`,
        label: `Stalker · ${new URL(res.finalUrl).hostname}`,
        channels: stalkerChannels.length,
        errors: 0,
      };
      setSources((prev) => (replace ? [source] : [...prev, source]));
      const nextCreds: ProviderCreds = {
        type: "stalker",
        server: res.finalUrl,
        mac: normalizedMac,
        ...(res.token ? { token: res.token } : {}),
        isFullStalkerPortal: res.isFullStalkerPortal,
        ...cleanIdentity,
      };
      setProviderCreds(nextCreds);
      notify("ok", `Loaded ${res.count} channels from Stalker Portal.`);
      setBusy(false);
      // Load optional VOD & Series in the background so live channels appear immediately.
      void stalkerVod({
        data: {
          server: res.finalUrl,
          mac: normalizedMac,
          ...(res.token ? { token: res.token } : {}),
          isFullStalkerPortal: res.isFullStalkerPortal,
          ...cleanIdentity,
        },
      })
        .then((vod) => {
          setMovies(vod.movies);
          setSeries(vod.series);
          if (vod.token && vod.token !== res.token) {
            setProviderCreds((prev) =>
              prev?.type === "stalker" ? { ...prev, token: vod.token } : prev,
            );
          }
        })
        .catch(() => {
          // VOD/series are optional — live channels still work without them.
        });
    } catch (e) {
      setBusy(false);
      notify("error", e instanceof Error ? e.message : "Stalker login failed.");
    }
  }

  async function handleStalkerLogin() {
    if (!stalkerServer.trim() || !stalkerMac.trim()) {
      notify("error", "Server URL and MAC address are required.");
      return;
    }
    const normalizedMac = normalizeStalkerMacAddress(stalkerMac);
    if (normalizedMac) setStalkerMac(normalizedMac);
    void runStalker(stalkerServer, normalizedMac ?? stalkerMac, false, {
      serialNumber: stalkerSerial,
      deviceId1: stalkerDeviceId1,
      deviceId2: stalkerDeviceId2,
      username: stalkerUsername,
      password: stalkerPassword,
    });
  }

  async function handleDeriveStalkerDeviceIds() {
    const derived = await deriveStalkerDeviceIdsFromMac(stalkerMac);
    if (!derived) {
      notify("error", "Enter a valid MAC address first to derive Device IDs.");
      return;
    }
    setStalkerDeviceId1(derived.deviceId1);
    setStalkerDeviceId2(derived.deviceId2);
    notify("ok", "Derived Device ID 1 & 2 from MAC address.");
  }

  const resolveStalkerPlayback = useCallback(
    async (
      c: Channel,
    ): Promise<{ channel: Channel; stalkerProxy?: StalkerProxyAuth | null } | null> => {
      if (providerCreds?.type !== "stalker" || !c.stalkerCmd) {
        return { channel: c, stalkerProxy: null };
      }
      try {
        const res = await stalkerResolveStream({
          data: {
            server: providerCreds.server,
            mac: providerCreds.mac,
            ...(providerCreds.token ? { token: providerCreds.token } : {}),
            ...(providerCreds.isFullStalkerPortal !== undefined
              ? { isFullStalkerPortal: providerCreds.isFullStalkerPortal }
              : {}),
            ...(providerCreds.serialNumber ? { serialNumber: providerCreds.serialNumber } : {}),
            ...(providerCreds.deviceId1 ? { deviceId1: providerCreds.deviceId1 } : {}),
            ...(providerCreds.deviceId2 ? { deviceId2: providerCreds.deviceId2 } : {}),
            ...(providerCreds.username ? { username: providerCreds.username } : {}),
            ...(providerCreds.password ? { password: providerCreds.password } : {}),
            cmd: c.stalkerCmd,
            type: c.stalkerType ?? "itv",
            ...(c.stalkerMovieId ? { movieId: c.stalkerMovieId } : {}),
            ...(c.stalkerHasFiles ? { hasFiles: c.stalkerHasFiles } : {}),
            ...(c.stalkerSeriesEpisode !== undefined
              ? { seriesEpisode: c.stalkerSeriesEpisode }
              : {}),
            ...(c.requiresCreateLink === false
              ? { useHttpTmpLink: false, useLoadBalancing: false }
              : {}),
          },
        });
        if (res.token && res.token !== providerCreds.token) {
          setProviderCreds((prev) =>
            prev?.type === "stalker"
              ? {
                  ...prev,
                  token: res.token,
                  server: res.endpoint,
                  isFullStalkerPortal: res.isFullStalkerPortal,
                }
              : prev,
          );
        }
        const origin = (() => {
          try {
            return new URL(res.endpoint).origin;
          } catch {
            return undefined;
          }
        })();
        const stalkerProxy: StalkerProxyAuth | null = res.requiresHeaders
          ? {
              mac: providerCreds.mac,
              ...(res.token ? { token: res.token } : {}),
              ...(providerCreds.serialNumber ? { sn: providerCreds.serialNumber } : {}),
              ...(origin ? { origin } : {}),
            }
          : null;
        return {
          channel: { ...c, url: res.url },
          stalkerProxy,
        };
      } catch (e) {
        notify("error", e instanceof Error ? e.message : "Could not resolve Stalker stream link.");
        return null;
      }
    },
    [providerCreds, stalkerResolveStream, notify],
  );

  function playLiveChannel(c: Channel) {
    if (providerCreds?.type === "stalker" && c.stalkerCmd) {
      void (async () => {
        const resolved = await resolveStalkerPlayback(c);
        if (!resolved) return;
        setPlayingProxy(resolved.stalkerProxy ?? null);
        setPlaying(resolved.channel);
      })();
      return;
    }
    setPlayingProxy(null);
    setPlaying(c);
  }

  const loadSeriesEpisodes = useCallback(
    async (s: SeriesItem): Promise<SeriesItem> => {
      try {
        if (providerCreds?.type === "stalker") {
          const { seasons, token } = await stalkerSeriesEpisodes({
            data: {
              server: providerCreds.server,
              mac: providerCreds.mac,
              ...(providerCreds.token ? { token: providerCreds.token } : {}),
              ...(providerCreds.isFullStalkerPortal !== undefined
                ? { isFullStalkerPortal: providerCreds.isFullStalkerPortal }
                : {}),
              ...(providerCreds.serialNumber ? { serialNumber: providerCreds.serialNumber } : {}),
              ...(providerCreds.deviceId1 ? { deviceId1: providerCreds.deviceId1 } : {}),
              ...(providerCreds.deviceId2 ? { deviceId2: providerCreds.deviceId2 } : {}),
              ...(providerCreds.username ? { username: providerCreds.username } : {}),
              ...(providerCreds.password ? { password: providerCreds.password } : {}),
              seriesId: s.id,
              origin: s.stalkerOrigin ?? "series",
            },
          });
          if (token && token !== providerCreds.token) {
            setProviderCreds((prev) => (prev?.type === "stalker" ? { ...prev, token } : prev));
          }
          const updated = { ...s, seasons };
          setSeries((prev) => prev.map((x) => (x.id === s.id ? updated : x)));
          return updated;
        }
        const { seasons } = await xtreamSeriesEpisodes({
          data: {
            server: xtreamServer,
            username: xtreamUser,
            password: xtreamPass,
            seriesId: s.id,
          },
        });
        const updated = { ...s, seasons };
        setSeries((prev) => prev.map((x) => (x.id === s.id ? updated : x)));
        return updated;
      } catch {
        notify("error", "Could not load episodes for this series.");
        return s;
      }
    },
    [
      notify,
      providerCreds,
      stalkerSeriesEpisodes,
      xtreamSeriesEpisodes,
      xtreamServer,
      xtreamUser,
      xtreamPass,
    ],
  );

  const saveChannelsToPlaylist = useCallback(
    async (items: Channel[], defaultName: string) => {
      if (items.length === 0) {
        notify("error", "Nothing to save.");
        return;
      }
      try {
        const entry = await saveSaved({
          data: {
            name: playlistName || defaultName,
            channels: items,
            source: sources.map((s) => s.label).join(", "),
            ...(providerCreds ? providerMeta(providerCreds) : {}),
          },
        });
        await loadSaved();
        notify("ok", `Saved "${entry.name}" with ${items.length} items.`);
      } catch (e) {
        notify("error", e instanceof Error ? e.message : "Could not save the playlist.");
      }
    },
    [playlistName, saveSaved, loadSaved, notify, sources, providerCreds],
  );

  const saveManagedPlaylist = useCallback(
    async (name: string, items: Channel[]) => {
      try {
        const entry = await saveSaved({
          data: {
            name,
            channels: items,
            source: sources.map((s) => s.label).join(", ") || "Managed playlist",
            ...(providerCreds ? providerMeta(providerCreds) : {}),
          },
        });
        await loadSaved();
        notify("ok", `Saved "${entry.name}" with ${items.length} channels.`);
      } catch (e) {
        notify("error", e instanceof Error ? e.message : "Could not save the playlist.");
      }
    },
    [saveSaved, loadSaved, notify, sources, providerCreds],
  );

  async function validate(target: Channel[]) {
    if (target.length === 0) {
      notify("error", "Import a playlist first.");
      return;
    }
    cancelRef.current = false;
    setBusy(true);
    setProgress({ done: 0, total: target.length });
    const urls = target.map((c) => c.url);
    for (let i = 0; i < urls.length; i += BATCH) {
      if (cancelRef.current) break;
      const slice = urls.slice(i, i + BATCH);
      try {
        const { results } = await runChecks({ data: { urls: slice, mode } });
        setChecks((prev) => {
          const next = { ...prev };
          for (const r of results) next[r.url] = r;
          return next;
        });
      } catch {
        notify("error", "A validation batch failed. Try again.");
      }
      setProgress({ done: Math.min(i + BATCH, urls.length), total: urls.length });
    }
    setBusy(false);
    setProgress(null);
  }

  const stats = useMemo(() => {
    let ok = 0;
    let dead = 0;
    let expired = 0;
    for (const c of channels) {
      const r = checks[c.url];
      if (!r) continue;
      if (r.status === "ok") ok++;
      else if (r.status === "expired") expired++;
      else dead++;
    }
    return {
      total: channels.length,
      ok,
      dead,
      expired,
      unchecked: channels.length - ok - dead - expired,
    };
  }, [channels, checks]);

  const allGroups = useMemo(() => {
    const map = new Map<string, { total: number; working: number }>();
    for (const c of channels) {
      const key = c.group ?? "Ungrouped";
      const entry = map.get(key) ?? { total: 0, working: 0 };
      entry.total++;
      if (checks[c.url]?.status === "ok") entry.working++;
      map.set(key, entry);
    }
    return [...map.entries()].sort((a, b) => b[1].total - a[1].total);
  }, [channels, checks]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return channels.filter((c) => {
      const r = checks[c.url];
      if (filter === "ok" && r?.status !== "ok") return false;
      if (filter === "dead" && (!r || r.status === "ok" || r.status === "expired")) return false;
      if (filter === "expired" && r?.status !== "expired") return false;
      if (filter === "unchecked" && r) return false;
      if (q && !(c.name.toLowerCase().includes(q) || (c.group ?? "").toLowerCase().includes(q)))
        return false;
      return true;
    });
  }, [channels, checks, filter, search]);

  const channelPages = Math.max(1, Math.ceil(visible.length / CHANNEL_PAGE_SIZE));
  const safeChannelPage = Math.min(channelPage, channelPages);
  const pageRows = visible.slice(
    (safeChannelPage - 1) * CHANNEL_PAGE_SIZE,
    safeChannelPage * CHANNEL_PAGE_SIZE,
  );

  useEffect(() => {
    setChannelPage(1);
  }, [filter, search, channels]);

  function currentSelection(): Channel[] {
    return workingOnly ? channels.filter((c) => checks[c.url]?.status === "ok") : channels;
  }

  function handleSave() {
    const selection = currentSelection();
    if (selection.length === 0) {
      notify(
        "error",
        workingOnly ? "No working channels yet — run validation first." : "Nothing to save.",
      );
      return;
    }
    void (async () => {
      try {
        const entry = await saveSaved({
          data: {
            name: playlistName,
            channels: selection,
            source: sources.map((s) => s.label).join(", "),
            ...(providerCreds ? providerMeta(providerCreds) : {}),
          },
        });
        await loadSaved();
        setPlaylistName("");
        notify("ok", `Saved "${entry.name}" with ${selection.length} channels.`);
      } catch (e) {
        notify("error", e instanceof Error ? e.message : "Could not save the playlist.");
      }
    })();
  }

  function exportNow() {
    const selection = currentSelection();
    if (selection.length === 0) {
      notify("error", "Nothing to export yet.");
      return;
    }
    downloadFile(safeFileName(playlistName || "streamcheck-playlist", "m3u"), buildM3U(selection));
  }

  async function copyM3U(name: string, content: string) {
    try {
      await copyToClipboard(content);
      notify("ok", `Copied "${name}" to the clipboard.`);
    } catch {
      notify("error", "Could not copy the playlist.");
    }
  }

  function copyGroup(name: string) {
    const groupChannels = channels.filter((c) => (c.group ?? "Ungrouped") === name);
    if (groupChannels.length === 0) {
      notify("error", "That group has no channels to copy.");
      return;
    }
    void copyM3U(`iptv-${name}`, buildM3U(groupChannels));
  }

  function exportGroup(name: string) {
    const groupChannels = channels.filter((c) => (c.group ?? "Ungrouped") === name);
    if (groupChannels.length === 0) {
      notify("error", "That group has no channels to export.");
      return;
    }
    downloadFile(safeFileName(`iptv-${name}`, "m3u"), buildM3U(groupChannels));
  }

  async function exportAllGroups() {
    if (allGroups.length === 0) return;
    setGroupExportBusy(true);
    let exported = 0;
    for (const [name] of allGroups) {
      const groupChannels = channels.filter((c) => (c.group ?? "Ungrouped") === name);
      if (groupChannels.length === 0) continue;
      downloadFile(safeFileName(`iptv-${name}`, "m3u"), buildM3U(groupChannels));
      exported++;
      await new Promise((r) => setTimeout(r, 250));
    }
    setGroupExportBusy(false);
    notify("ok", `Exported ${exported} group files.`);
  }

  function loadSavedPlaylist(p: SavedPlaylist) {
    const movieEntries = p.channels.filter((c) => c.kind === "movie");
    const seriesEntries = p.channels.filter((c) => c.kind === "series");

    if (movieEntries.length > 0) {
      setMovies(
        movieEntries.map((c) => ({
          id: c.id,
          name: c.name,
          url: c.url,
          ...(c.group ? { group: c.group } : {}),
          ...(c.logo ? { logo: c.logo } : {}),
          ...(c.tvgId ? { tvgId: c.tvgId } : {}),
        })),
      );
    } else {
      setMovies([]);
    }

    if (seriesEntries.length > 0) {
      const bySeries = new Map<string, Channel[]>();
      for (const c of seriesEntries) {
        const key = c.series ?? "Series";
        const arr = bySeries.get(key) ?? [];
        arr.push(c);
        bySeries.set(key, arr);
      }
      const reconstructed: SeriesItem[] = [...bySeries.entries()].map(([name, epChannels]) => {
        const bySeason = new Map<
          number,
          { id: string; name: string; url: string; logo?: string }[]
        >();
        for (const ep of epChannels) {
          const num = ep.season ?? 1;
          const arr = bySeason.get(num) ?? [];
          arr.push({
            id: ep.id,
            name: ep.name,
            url: ep.url,
            ...(ep.logo ? { logo: ep.logo } : {}),
          });
          bySeason.set(num, arr);
        }
        const seasons: SeriesSeason[] = [...bySeason.entries()]
          .map(([num, episodes]) => ({ season: num, name: `Season ${num}`, episodes }))
          .sort((a, b) => a.season - b.season);
        const first = epChannels[0];
        return {
          id: name,
          name,
          ...(first?.group ? { group: first.group } : {}),
          ...(first?.logo ? { logo: first.logo } : {}),
          seasons,
        };
      });
      setSeries(reconstructed);
    } else {
      setSeries([]);
    }

    setChannels(p.channels);
    setIssues([]);

    const creds =
      p.provider === "xtream" && p.server && p.username && p.password
        ? ({
            type: "xtream",
            server: p.server,
            username: p.username,
            password: p.password,
          } as const)
        : p.provider === "stalker" && p.server && p.mac
          ? ({
              type: "stalker",
              server: p.server,
              mac: p.mac,
              ...(p.serialNumber ? { serialNumber: p.serialNumber } : {}),
              ...(p.deviceId1 ? { deviceId1: p.deviceId1 } : {}),
              ...(p.deviceId2 ? { deviceId2: p.deviceId2 } : {}),
            } as const)
          : null;

    if (creds) {
      setSources([{ id: p.id, label: p.name, channels: p.channels.length, errors: 0 }]);
      setProviderCreds(creds);
      if (creds.type === "xtream") {
        setSourceTab("xtream");
        setXtreamServer(creds.server);
        setXtreamUser(creds.username);
        setXtreamPass(creds.password);
      } else {
        setSourceTab("stalker");
        setStalkerServer(creds.server);
        setStalkerMac(creds.mac);
        setStalkerSerial(creds.serialNumber ?? "");
        setStalkerDeviceId1(creds.deviceId1 ?? "");
        setStalkerDeviceId2(creds.deviceId2 ?? "");
      }
      scrollToSources();
      notify(
        "ok",
        `Loaded "${p.name}" — reconnecting to ${creds.type === "xtream" ? "Xtream Codes" : "Stalker Portal"} to refresh your data.`,
      );
      if (creds.type === "xtream") {
        void runXtream(creds.server, creds.username, creds.password, true);
      } else {
        void runStalker(creds.server, creds.mac, true, {
          ...(creds.serialNumber ? { serialNumber: creds.serialNumber } : {}),
          ...(creds.deviceId1 ? { deviceId1: creds.deviceId1 } : {}),
          ...(creds.deviceId2 ? { deviceId2: creds.deviceId2 } : {}),
        });
      }
      return;
    }

    setSources([{ id: p.id, label: p.name, channels: p.channels.length, errors: 0 }]);
    notify("ok", `Loaded "${p.name}" into the workspace.`);
  }

  function scrollToSources() {
    requestAnimationFrame(() => {
      sourcesRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  function fillCredential(cred: DetectedCredential) {
    setMarkedKeys((prev) => ({ ...prev, [credentialKey(cred)]: true }));

    if (cred.type === "xtream") {
      setXtreamServer(cred.server);
      setXtreamUser(cred.username);
      setXtreamPass(cred.password);
      setSourceTab("xtream");
      notify("ok", "Detected an Xtream Codes login — fields filled in.");
    } else if (cred.type === "stalker") {
      setStalkerServer(cred.server);
      setStalkerMac(cred.mac);
      setStalkerSerial(cred.serial ?? "");
      setStalkerDeviceId1(cred.deviceId1 ?? "");
      setStalkerDeviceId2(cred.deviceId2 ?? "");
      setStalkerUsername(cred.username ?? "");
      setStalkerPassword(cred.password ?? "");
      setSourceTab("stalker");
      notify("ok", "Detected a Stalker Portal MAC — fields filled in.");
    } else {
      if (cred.urls.length === 1) {
        setSingleUrl(cred.urls[0] ?? "");
        setBulkUrls("");
      } else {
        setSingleUrl("");
        setBulkUrls(cred.urls.join("\n"));
      }
      setSourceTab("m3u");
      notify(
        "ok",
        `Detected ${cred.urls.length} playlist link${cred.urls.length === 1 ? "" : "s"} — fields filled in.`,
      );
    }
    scrollToSources();
  }

  /** Really connects to the provider and reports whether the credentials work. */
  async function validateCredential(cred: DetectedCredential): Promise<CredStatus> {
    if (cred.type === "xtream") {
      try {
        const res = await xtreamCheck({
          data: { server: cred.server, username: cred.username, password: cred.password },
        });
        return {
          state: res.ok ? "valid" : "invalid",
          message: res.ok ? res.detail : res.detail || "Invalid credentials.",
        };
      } catch (e) {
        return {
          state: "invalid",
          message: e instanceof Error ? e.message : "Could not reach the server.",
        };
      }
    }

    if (cred.type === "stalker") {
      const serialNumber = (cred.serial ?? "").trim();
      const deviceId1 = (cred.deviceId1 ?? "").trim();
      const deviceId2 = (cred.deviceId2 ?? "").trim();
      const username = (cred.username ?? "").trim();
      const password = cred.password ?? "";
      try {
        const res = await stalkerCheck({
          data: {
            server: cred.server,
            mac: cred.mac,
            ...(serialNumber ? { serialNumber } : {}),
            ...(deviceId1 ? { deviceId1 } : {}),
            ...(deviceId2 ? { deviceId2 } : {}),
            ...(username ? { username } : {}),
            ...(password ? { password } : {}),
          },
        });
        return {
          state: res.ok ? "valid" : "invalid",
          message: res.ok
            ? `Portal accepted the MAC · ${res.count} channels`
            : "Portal answered but returned no channels.",
        };
      } catch (e) {
        return {
          state: "invalid",
          message: e instanceof Error ? e.message : "Stalker login failed.",
        };
      }
    }

    // M3U: a link is valid when it loads and yields at least one channel.
    const urls = cred.urls.filter(Boolean);
    if (urls.length === 0) {
      return { state: "invalid", message: "No playlist links to check." };
    }
    let working = 0;
    let lastError = "";
    for (const url of urls) {
      try {
        const res = await fetchRemote({ data: { url } });
        const parsed = parseM3U(res.text);
        if (parsed.channels.length > 0) working += 1;
        else lastError = "Loaded but no channels were found.";
      } catch (e) {
        lastError = e instanceof Error ? e.message : "Could not load that link.";
      }
    }
    if (working > 0) {
      return {
        state: "valid",
        message: `${working} of ${urls.length} link${urls.length === 1 ? "" : "s"} working`,
      };
    }
    return { state: "invalid", message: lastError || "No working playlist links." };
  }

  async function runValidate(cred: DetectedCredential): Promise<CredStatus> {
    const key = credentialKey(cred);
    setCredStatus((prev) => ({ ...prev, [key]: { state: "checking" } }));
    let result: CredStatus;
    try {
      result = await validateCredential(cred);
    } catch (e) {
      result = {
        state: "invalid",
        message: e instanceof Error ? e.message : "Could not check that credential.",
      };
    }
    setCredStatus((prev) => ({ ...prev, [key]: result }));
    return result;
  }

  async function validateAll() {
    if (validatingAll || detectedList.length === 0) return;
    setValidatingAll(true);

    const total = detectedList.length;
    const queue = [...detectedList];
    let done = 0;
    let working = 0;
    setAutoProgress({ done: 0, total });

    async function worker() {
      for (;;) {
        const cred = queue.shift();
        if (!cred) return;
        const result = await runValidate(cred);
        if (result.state === "valid") working += 1;
        done += 1;
        setAutoProgress({ done, total });
      }
    }

    try {
      await Promise.all(Array.from({ length: Math.min(4, total) }, () => worker()));
      notify(
        working > 0 ? "ok" : "error",
        `Checked ${total} credential${total === 1 ? "" : "s"} — ${working} working.`,
      );
    } finally {
      setValidatingAll(false);
      setAutoProgress(null);
    }
  }

  function runAutoDetect(text: string) {
    const found = detectCredentials(text);
    setDetectedList(found);
    setCredStatus({});
    setMarkedKeys({});
    setAutoPage(1);
    setAutoWorkingOnly(false);

    if (found.length === 0) {
      const single = detectCredential(text);
      notify(
        "error",
        single.ok ? "Couldn't recognise any credentials in that text." : single.reason,
      );
      return;
    }

    if (found.length === 1) {
      fillCredential(found[0] as DetectedCredential);
      return;
    }

    notify("ok", `Found ${found.length} credentials — validate, then pick one to fill.`);
  }

  function handleAutoFill() {
    runAutoDetect(autoDetectText);
  }

  async function readAutoFile(file: File) {
    let text = "";
    try {
      text = await file.text();
    } catch {
      notify("error", "Couldn't read that file.");
      return;
    }

    // Files saved by Windows tools often start with a UTF-8 BOM, which would
    // otherwise become part of the first line and break detection.
    text = text.replace(/^\uFEFF/, "");

    setAutoDetectText(text);
    runAutoDetect(text);
  }

  async function handleAutoFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    await readAutoFile(file);
  }

  function resetWorkspace() {
    setChannels([]);
    setIssues([]);
    setSources([]);
    setChecks({});
    setMovies([]);
    setSeries([]);
    setProviderCreds(null);
    setManagerResetKey((k) => k + 1);
  }

  function clearFilledValues() {
    // M3U
    setSingleUrl("");
    setBulkUrls("");
    setPlaylistName("");
    // Xtream
    setXtreamServer("");
    setXtreamUser("");
    setXtreamPass("");
    // Stalker
    setStalkerServer("");
    setStalkerMac("");
    setStalkerSerial("");
    setStalkerDeviceId1("");
    setStalkerDeviceId2("");
    setStalkerUsername("");
    setStalkerPassword("");
    // Auto Detect
    setAutoDetectText("");
    setDetectedList([]);
    setCredStatus({});
    setMarkedKeys({});
    setAutoPage(1);
    setAutoWorkingOnly(false);
    // Table controls
    setSearch("");
    setFilter("all");
    setChannelPage(1);
    setSourceTab("m3u");
  }

  function resetAll() {
    resetWorkspace();
    clearFilledValues();
    notify("ok", "Workspace cleared.");
  }

  const errorIssues = issues.filter((i) => i.severity === "error");
  const warnIssues = issues.filter((i) => i.severity === "warning");

  return (
    <main className="mx-auto max-w-7xl px-5 py-10">
      <header className="rise-in mb-8 flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <span className="relative flex size-2">
              <span className="relative inline-flex size-2 rounded-full bg-primary" />
            </span>
            <p className="text-xs font-medium text-primary">Streamcheck · Live signal</p>
          </div>
          <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-5xl">
            IPTV playlist <span className="text-primary">validator</span>
          </h1>
          <p className="mt-3 max-w-xl text-sm text-muted-foreground sm:text-base">
            Import M3U links or files, check every channel strictly, then save and export a clean
            playlist under your own name.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            to="/accounts"
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-secondary px-3 py-2 text-xs font-medium text-secondary-foreground transition-colors hover:bg-muted"
          >
            <Upload className="size-3.5" />
            Import accounts
          </Link>
          <Button variant="ghost" size="sm" onClick={resetAll}>
            Clear workspace
          </Button>
        </div>
      </header>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-5">
          <div ref={sourcesRef}>
            <Panel
              title={
                sourceTab === "manage"
                  ? "Manage loaded playlist"
                  : sourceTab === "downloader"
                    ? "Video downloader"
                    : sourceTab === "torrent"
                      ? "Torrent video player"
                      : "Add sources"
              }
              subtitle={
                sourceTab === "manage"
                  ? "Modify groups, add or edit channel data, rename or merge categories, and generate your final M3U file."
                  : sourceTab === "downloader"
                    ? "Paste any video URL to view available resolutions and audio formats, then download directly."
                    : sourceTab === "torrent"
                      ? "Add a torrent magnet link or .torrent file to list its video files and stream them directly in the player."
                      : "Import from M3U links, Xtream Codes, or Stalker Portal."
              }
            >
              <div className="space-y-4">
                <div className="flex overflow-x-auto rounded-lg border border-border bg-background/40 p-1 shadow-inner">
                  {(
                    [
                      { key: "m3u", label: "M3U Link", Icon: Link2 },
                      { key: "xtream", label: "Xtream Codes", Icon: KeyRound },
                      { key: "stalker", label: "Stalker Portal", Icon: Router },
                      { key: "auto", label: "Auto Detect", Icon: Sparkles },
                      { key: "manage", label: "Manage Playlist", Icon: FolderKanban },
                      { key: "downloader", label: "Downloader", Icon: Download },
                      { key: "torrent", label: "Torrent Player", Icon: Magnet },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.key}
                      onClick={() => setSourceTab(t.key)}
                      className={`inline-flex flex-1 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 py-2 text-xs font-medium whitespace-nowrap transition-colors ${
                        sourceTab === t.key
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <t.Icon className="size-3.5" />
                      {t.label}
                      {t.key === "manage" && channels.length > 0 && (
                        <span className="font-mono text-[11px] opacity-80 tabular-nums">
                          ({channels.length.toLocaleString()})
                        </span>
                      )}
                    </button>
                  ))}
                </div>

                {sourceTab === "m3u" && (
                  <>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <Input
                        value={singleUrl}
                        onChange={(e) => setSingleUrl(e.target.value)}
                        placeholder="https://example.com/playlist.m3u"
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void addSingleUrl(singleUrl);
                        }}
                      />
                      <Button
                        variant="primary"
                        className="whitespace-nowrap"
                        disabled={busy}
                        onClick={() => void addSingleUrl(singleUrl)}
                      >
                        {busy && <Spinner />}
                        Fetch link
                      </Button>
                    </div>
                    <div>
                      <label className="mb-2 block text-xs font-medium text-muted-foreground">
                        Multiple playlist links (one per line)
                      </label>
                      <Textarea
                        rows={4}
                        value={bulkUrls}
                        onChange={(e) => setBulkUrls(e.target.value)}
                        placeholder={
                          "https://host-a.tv/list.m3u\nhttps://host-b.tv/get.php?type=m3u_plus"
                        }
                      />
                      <div className="mt-2 flex items-center gap-2">
                        <Button size="sm" disabled={busy} onClick={() => void addBulkUrls()}>
                          {busy && <Spinner />}
                          Fetch all links
                        </Button>
                        <span className="text-xs text-muted-foreground">
                          {parseUrlList(bulkUrls).length} valid links
                        </span>
                      </div>
                    </div>
                    <div className="rounded-lg border border-dashed border-border p-4 text-center">
                      <input
                        ref={fileRef}
                        type="file"
                        accept=".m3u,.m3u8,.txt,text/plain"
                        multiple
                        className="hidden"
                        onChange={(e) => void handleFiles(e.target.files)}
                      />
                      <p className="text-sm">Upload .m3u, .m3u8 or .txt files</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Playlists are parsed directly; text files of links are queued above.
                      </p>
                      <Button size="sm" className="mt-3" onClick={() => fileRef.current?.click()}>
                        Choose files
                      </Button>
                    </div>
                  </>
                )}

                {sourceTab === "xtream" && (
                  <div className="space-y-3">
                    <Input
                      value={xtreamServer}
                      onChange={(e) => setXtreamServer(e.target.value)}
                      placeholder="http://panel.example.com:8080"
                    />
                    <Input
                      value={xtreamUser}
                      onChange={(e) => setXtreamUser(e.target.value)}
                      placeholder="Username"
                    />
                    <Input
                      value={xtreamPass}
                      onChange={(e) => setXtreamPass(e.target.value)}
                      type="password"
                      placeholder="Password"
                    />
                    <Button
                      variant="primary"
                      className="w-full"
                      disabled={busy}
                      onClick={() => void handleXtreamLogin()}
                    >
                      {busy ? (
                        <>
                          <Spinner /> Connecting…
                        </>
                      ) : (
                        "Connect & load streams"
                      )}
                    </Button>
                    <p className="text-[11px] text-muted-foreground">
                      Authenticates with the Xtream Codes API, fetches all live stream categories
                      and channels, then loads them into the workspace for validation.
                    </p>
                  </div>
                )}

                {sourceTab === "stalker" && (
                  <div className="space-y-3">
                    <Input
                      value={stalkerServer}
                      onChange={(e) => setStalkerServer(e.target.value)}
                      placeholder="http://portal.example.com:8080/c"
                    />
                    <Input
                      value={stalkerMac}
                      onChange={(e) => setStalkerMac(e.target.value)}
                      onBlur={() => {
                        const normalized = normalizeStalkerMacAddress(stalkerMac);
                        if (normalized) setStalkerMac(normalized);
                      }}
                      placeholder="00:1A:79:XX:XX:XX"
                    />
                    <Input
                      value={stalkerSerial}
                      onChange={(e) => setStalkerSerial(e.target.value)}
                      placeholder="Serial number (optional)"
                    />
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-muted-foreground">
                          Device binding (optional — only set if pinned on portal)
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={!normalizeStalkerMacAddress(stalkerMac)}
                          onClick={() => void handleDeriveStalkerDeviceIds()}
                        >
                          Derive from MAC
                        </Button>
                      </div>
                      <Input
                        value={stalkerDeviceId1}
                        onChange={(e) => setStalkerDeviceId1(e.target.value)}
                        placeholder="Device ID 1 (optional)"
                      />
                      <Input
                        value={stalkerDeviceId2}
                        onChange={(e) => setStalkerDeviceId2(e.target.value)}
                        placeholder="Device ID 2 (optional)"
                      />
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <Input
                        value={stalkerUsername}
                        onChange={(e) => setStalkerUsername(e.target.value)}
                        placeholder="Portal login (optional)"
                      />
                      <Input
                        value={stalkerPassword}
                        onChange={(e) => setStalkerPassword(e.target.value)}
                        type="password"
                        placeholder="Portal password (optional)"
                      />
                    </div>
                    <Button
                      variant="primary"
                      className="w-full"
                      disabled={busy}
                      onClick={() => void handleStalkerLogin()}
                    >
                      {busy ? (
                        <>
                          <Spinner /> Connecting…
                        </>
                      ) : (
                        "Connect & load streams"
                      )}
                    </Button>
                    <p className="text-[11px] text-muted-foreground">
                      Auto-discovers portal.php or stalker_portal/server/load.php, performs the
                      MAG250 MAC handshake &amp; profile adoption, and loads live channels, movies,
                      and series.
                    </p>
                  </div>
                )}

                {sourceTab === "auto" && (
                  <div className="space-y-4">
                    <div className="relative">
                      <span className="pointer-events-none absolute top-3 left-3 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                        <Sparkles className="size-3.5 text-accent" />
                        Paste credentials
                      </span>
                      <Textarea
                        rows={6}
                        className="pt-9"
                        value={autoDetectText}
                        onChange={(e) => setAutoDetectText(e.target.value)}
                        placeholder={
                          "Paste anything, for example:\nhttp://portal.example.com  00:1A:79:XX:XX:XX\nUsername: user  Password: pass  Server: http://panel.example.com:8080\nhttps://example.com/playlist.m3u"
                        }
                      />
                    </div>

                    <input
                      ref={autoFileRef}
                      type="file"
                      accept=".txt,.csv,.m3u,.m3u8,.json,.log,text/plain,text/*"
                      className="hidden"
                      onChange={(e) => void handleAutoFile(e)}
                    />

                    <Button
                      variant="primary"
                      size="lg"
                      className="w-full"
                      disabled={!autoDetectText.trim()}
                      onClick={handleAutoFill}
                    >
                      <Sparkles className="size-4" />
                      Auto fill
                    </Button>

                    <button
                      type="button"
                      onClick={() => autoFileRef.current?.click()}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setAutoDrag(true);
                      }}
                      onDragLeave={() => setAutoDrag(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setAutoDrag(false);
                        const file = e.dataTransfer.files?.[0];
                        if (file) void readAutoFile(file);
                      }}
                      className={cn(
                        "flex w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-4 text-center transition-colors",
                        autoDrag
                          ? "border-accent bg-accent/10 text-accent"
                          : "border-border bg-background/40 text-muted-foreground hover:border-accent/50 hover:bg-accent/5 hover:text-foreground",
                      )}
                    >
                      <span className="flex size-10 items-center justify-center rounded-full bg-accent/10 text-accent">
                        <FileUp className="size-5" />
                      </span>
                      <span className="text-xs font-medium">
                        Drop a text file here or click to browse
                      </span>
                      <span className="text-[11px] text-muted-foreground">
                        .txt, .csv, .m3u, .m3u8: we find every credential inside
                      </span>
                    </button>

                    {detectedList.length > 1 &&
                      (() => {
                        const visibleList = autoWorkingOnly
                          ? detectedList.filter(
                              (c) => credStatus[credentialKey(c)]?.state === "valid",
                            )
                          : detectedList;
                        const totalPages = Math.max(
                          1,
                          Math.ceil(visibleList.length / AUTO_PAGE_SIZE),
                        );
                        const safePage = Math.min(autoPage, totalPages);
                        const pageItems = visibleList.slice(
                          (safePage - 1) * AUTO_PAGE_SIZE,
                          safePage * AUTO_PAGE_SIZE,
                        );

                        return (
                          <div className="overflow-hidden rounded-xl border border-border bg-background/40">
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2">
                              <span className="flex items-center gap-1.5 text-xs font-medium">
                                <ListVideo className="size-3.5 text-muted-foreground" />
                                {autoWorkingOnly
                                  ? `Working ${visibleList.length} of ${detectedList.length}`
                                  : `Found ${detectedList.length} credentials`}
                                {autoProgress && (
                                  <span className="font-normal text-muted-foreground">
                                    · {autoProgress.done}/{autoProgress.total}
                                  </span>
                                )}
                              </span>
                              <span className="flex items-center gap-1.5">
                                <Button
                                  size="sm"
                                  variant={autoWorkingOnly ? "secondary" : "ghost"}
                                  onClick={() => {
                                    setAutoWorkingOnly((v) => !v);
                                    setAutoPage(1);
                                  }}
                                  title="Show only credentials that validated"
                                >
                                  <Filter className="size-3.5" />
                                  Working only
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={validatingAll}
                                  onClick={() => void validateAll()}
                                >
                                  {validatingAll ? (
                                    <Spinner className="size-3.5" />
                                  ) : (
                                    <ShieldCheck className="size-3.5" />
                                  )}
                                  {validatingAll ? "Checking…" : "Validate all"}
                                </Button>
                              </span>
                            </div>

                            {autoProgress && (
                              <div className="h-1 w-full overflow-hidden bg-muted">
                                <div
                                  className="h-full w-full origin-left bg-accent transition-transform duration-200"
                                  style={{
                                    transform: `scaleX(${Math.round((autoProgress.done / Math.max(1, autoProgress.total)) * 100) / 100})`,
                                  }}
                                />
                              </div>
                            )}

                            {pageItems.length === 0 ? (
                              <div className="flex flex-col items-center gap-1.5 px-4 py-8 text-center">
                                <Filter className="size-5 text-muted-foreground" />
                                <p className="text-xs font-medium">No working credentials yet</p>
                                <p className="text-[11px] text-muted-foreground">
                                  Run Validate all, or turn off “Working only” to see every detected
                                  row.
                                </p>
                              </div>
                            ) : (
                              <ul className="divide-y divide-border">
                                {pageItems.map((cred) => {
                                  const key = credentialKey(cred);
                                  const info = describeCredential(cred);
                                  const meta = CREDENTIAL_META[cred.type];
                                  const status = credStatus[key];
                                  const marked = markedKeys[key];
                                  const checking = status?.state === "checking";
                                  const valid = status?.state === "valid";

                                  return (
                                    <li
                                      key={key}
                                      className="flex flex-wrap items-center gap-3 px-3 py-2.5 transition-colors hover:bg-muted/40 sm:flex-nowrap"
                                    >
                                      <span
                                        className={cn(
                                          "flex size-8 shrink-0 items-center justify-center rounded-lg border",
                                          meta.tone === "accent" &&
                                            "border-accent/30 bg-accent/10 text-accent",
                                          meta.tone === "primary" &&
                                            "border-primary/30 bg-primary/10 text-primary",
                                          meta.tone === "success" &&
                                            "border-success/30 bg-success/10 text-success",
                                        )}
                                      >
                                        <meta.Icon className="size-4" />
                                      </span>

                                      <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          <p className="text-xs font-medium">{info.type}</p>
                                          <Badge tone={meta.tone}>
                                            {cred.type === "m3u"
                                              ? `${cred.urls.length} link${cred.urls.length === 1 ? "" : "s"}`
                                              : cred.type === "xtream"
                                                ? "Login"
                                                : "MAC"}
                                          </Badge>
                                          {marked && (
                                            <Badge tone="success">
                                              <CheckCircle2 className="size-3" />
                                              Marked
                                            </Badge>
                                          )}
                                        </div>
                                        <p className="truncate font-mono text-[11px] text-muted-foreground">
                                          {info.detail}
                                        </p>
                                        {status?.message && (
                                          <p
                                            className={cn(
                                              "mt-0.5 text-[11px]",
                                              valid
                                                ? "text-success"
                                                : checking
                                                  ? "text-muted-foreground"
                                                  : "text-destructive",
                                            )}
                                          >
                                            {status.message}
                                          </p>
                                        )}
                                      </div>

                                      <div className="flex shrink-0 items-center gap-2">
                                        <Button
                                          size="sm"
                                          variant="secondary"
                                          disabled={checking}
                                          onClick={() => void runValidate(cred)}
                                        >
                                          {checking ? (
                                            <Spinner className="size-3.5" />
                                          ) : (
                                            <ShieldCheck className="size-3.5" />
                                          )}
                                          {checking ? "Checking" : "Validate"}
                                        </Button>
                                        <Button
                                          size="sm"
                                          variant="primary"
                                          disabled={!valid}
                                          onClick={() => fillCredential(cred)}
                                        >
                                          <TextCursorInput className="size-3.5" />
                                          Fill
                                        </Button>
                                      </div>
                                    </li>
                                  );
                                })}
                              </ul>
                            )}

                            {totalPages > 1 && (
                              <div className="flex items-center justify-between gap-2 border-t border-border bg-muted/30 px-3 py-2">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={safePage <= 1}
                                  onClick={() => setAutoPage(safePage - 1)}
                                >
                                  <ChevronLeft className="size-3.5" />
                                  Prev
                                </Button>
                                <span className="text-[11px] text-muted-foreground">
                                  Page {safePage} of {totalPages}
                                </span>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={safePage >= totalPages}
                                  onClick={() => setAutoPage(safePage + 1)}
                                >
                                  Next
                                  <ChevronRight className="size-3.5" />
                                </Button>
                              </div>
                            )}
                          </div>
                        );
                      })()}

                    <p className="text-[11px] text-muted-foreground">
                      Paste a portal + MAC, an Xtream Codes login, or an M3U link, or drop a text
                      file with several of them. We detect the type and, when there’s just one, fill
                      the matching tab and switch to it. With several results, hit Validate to
                      confirm a row really works, then Fill it: the row is marked once used.
                      Connecting stays manual.
                    </p>
                  </div>
                )}

                <div className={sourceTab === "manage" ? "" : "hidden"}>
                  <PlaylistManager
                    key={managerResetKey}
                    channels={channels}
                    onChangeChannels={setChannels}
                    checks={checks}
                    playlistName={playlistName}
                    onChangePlaylistName={setPlaylistName}
                    onPlayChannel={playLiveChannel}
                    {...(playing ? { playingId: playing.id } : {})}
                    onSavePlaylist={saveManagedPlaylist}
                    onGoToImport={() => setSourceTab("m3u")}
                    onNotify={notify}
                  />
                </div>

                <div className={sourceTab === "downloader" ? "" : "hidden"}>
                  <VideoDownloader onNotify={notify} />
                </div>

                <div className={sourceTab === "torrent" ? "" : "hidden"}>
                  <TorrentPlayer onNotify={notify} />
                </div>

                {sources.length > 0 &&
                  sourceTab !== "manage" &&
                  sourceTab !== "downloader" &&
                  sourceTab !== "torrent" && (
                    <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                      {sources.map((s) => (
                        <li
                          key={s.id}
                          className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                        >
                          <span className="truncate font-mono">{s.label}</span>
                          <span className="flex shrink-0 items-center gap-2">
                            <Badge tone="accent">{s.channels} channels</Badge>
                            {s.errors > 0 && (
                              <Badge tone="danger">{s.note ?? `${s.errors} errors`}</Badge>
                            )}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
              </div>
            </Panel>
          </div>

          <Panel
            title="Validation"
            subtitle="Quick scan checks structure and reachability. Deep check opens each stream and inspects the data."
          >
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex rounded-lg border border-border bg-background/40 p-1 shadow-inner">
                {(["quick", "deep"] as Mode[]).map((m) => (
                  <button
                    key={m}
                    onClick={() => setMode(m)}
                    className={`rounded-md px-3 py-2 text-xs font-medium transition-colors ${
                      mode === m
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {m === "quick" ? "Quick scan" : "Deep check"}
                  </button>
                ))}
              </div>
              <Button variant="primary" disabled={busy} onClick={() => void validate(channels)}>
                {busy && <Spinner />}
                Validate all channels
              </Button>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => void validate(channels.filter((c) => !checks[c.url]))}
              >
                Only unchecked
              </Button>
              {busy && progress && (
                <Button size="sm" variant="danger" onClick={() => (cancelRef.current = true)}>
                  <Spinner /> Stop
                </Button>
              )}
            </div>

            {progress && (
              <div className="mt-4">
                <div className="h-2 overflow-hidden rounded-full bg-secondary">
                  <div
                    className="h-full w-full origin-left bg-primary transition-transform"
                    style={{
                      transform: `scaleX(${Math.round((progress.done / Math.max(progress.total, 1)) * 100) / 100})`,
                    }}
                  />
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  Checked {progress.done} of {progress.total}
                </p>
              </div>
            )}

            <dl className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                {
                  label: "Channels",
                  value: stats.total,
                  icon: Tv,
                  iconClass: "text-foreground",
                  tone: "text-foreground",
                },
                {
                  label: "Working",
                  value: stats.ok,
                  icon: CheckCircle2,
                  iconClass: "text-success",
                  tone: "text-success",
                },
                {
                  label: "Failed",
                  value: stats.dead,
                  icon: XCircle,
                  iconClass: "text-destructive",
                  tone: "text-destructive",
                },
                {
                  label: "Expired",
                  value: stats.expired,
                  icon: Hourglass,
                  iconClass: "text-warning",
                  tone: "text-warning",
                },
                {
                  label: "Unchecked",
                  value: stats.unchecked,
                  icon: Clock3,
                  iconClass: "text-muted-foreground",
                  tone: "text-muted-foreground",
                },
              ].map((s) => (
                <div
                  key={s.label}
                  className="rounded-lg border border-border bg-surface/60 px-3 py-3 transition-colors hover:border-primary/40"
                >
                  <div className="flex items-center justify-between">
                    <dt className="text-xs font-medium text-muted-foreground">{s.label}</dt>
                    <s.icon className={`size-4 ${s.iconClass}`} />
                  </div>
                  <dd className={`mt-2 font-display text-2xl font-semibold ${s.tone}`}>
                    {s.value.toLocaleString()}
                  </dd>
                </div>
              ))}
            </dl>

            {(errorIssues.length > 0 || warnIssues.length > 0) && (
              <div className="mt-5 rounded-lg border border-border bg-surface/50 p-3">
                <p className="text-xs font-medium">
                  Playlist format: {errorIssues.length} errors, {warnIssues.length} warnings
                </p>
                <ul className="mt-2 max-h-40 space-y-1 overflow-auto font-mono text-[11px] text-muted-foreground">
                  {[...errorIssues, ...warnIssues].slice(0, 40).map((i, idx) => (
                    <li key={idx}>
                      <span
                        className={i.severity === "error" ? "text-destructive" : "text-warning"}
                      >
                        line {i.line}
                      </span>{" "}
                      - {i.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Panel>

          <VodSection
            movies={movies}
            series={series}
            loadSeriesEpisodes={loadSeriesEpisodes}
            onSave={saveChannelsToPlaylist}
            resolvePlay={resolveStalkerPlayback}
          />

          <Panel
            title="Channels"
            subtitle={`${visible.length} of ${channels.length} channels`}
            action={
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search name or group"
                  className="w-44"
                />
                {(["all", "ok", "dead", "expired", "unchecked"] as StatusFilter[]).map((f) => (
                  <Button
                    key={f}
                    size="sm"
                    variant={filter === f ? "primary" : "ghost"}
                    onClick={() => setFilter(f)}
                  >
                    {f === "ok" ? "working" : f}
                  </Button>
                ))}
              </div>
            }
          >
            {channels.length === 0 ? (
              <div className="flex flex-col items-center gap-3 py-12 text-center">
                <span className="flex size-12 items-center justify-center rounded-2xl border border-primary/30 bg-primary/10 text-primary">
                  <Radio className="size-5" />
                </span>
                <div>
                  <p className="text-sm font-medium">No channels on air yet</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Add a playlist link or upload a file above, then validate.
                  </p>
                </div>
              </div>
            ) : (
              <>
                <div className="max-h-[540px] overflow-auto rounded-lg border border-border">
                  <table className="w-full text-left text-sm">
                    <thead className="sticky top-0 z-10 bg-surface/90 text-xs text-muted-foreground backdrop-blur">
                      <tr>
                        <th className="px-3 py-2.5 font-medium">Channel</th>
                        <th className="px-3 py-2.5 font-medium">Group</th>
                        <th className="px-3 py-2.5 font-medium">Status</th>
                        <th className="px-3 py-2.5 font-medium">Detail</th>
                        <th className="px-3 py-2.5 text-right font-medium">Play</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {pageRows.map((c) => {
                        const r = checks[c.url];
                        return (
                          <tr
                            key={c.id}
                            className={`transition-colors hover:bg-secondary/40 ${playing?.url === c.url ? "bg-primary/10 ring-1 ring-primary/30 ring-inset" : ""}`}
                          >
                            <td className="max-w-[300px] px-3 py-2">
                              <div className="flex items-center gap-2.5">
                                {c.logo ? (
                                  <img
                                    src={c.logo}
                                    alt=""
                                    loading="lazy"
                                    onError={(e) => {
                                      (e.currentTarget as HTMLImageElement).style.display = "none";
                                    }}
                                    className="h-9 w-14 shrink-0 rounded-md object-cover ring-1 ring-border"
                                  />
                                ) : (
                                  <span className="flex h-9 w-14 shrink-0 items-center justify-center rounded-md bg-gradient-to-br from-primary/20 to-accent/20 text-sm font-semibold text-foreground/70 ring-1 ring-border">
                                    {c.name.charAt(0).toUpperCase()}
                                  </span>
                                )}
                                <div className="min-w-0">
                                  <p className="truncate font-medium">{c.name}</p>
                                  <p className="truncate font-mono text-[11px] text-muted-foreground">
                                    {c.url}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-2 text-xs text-muted-foreground">
                              {c.group ?? "n/a"}
                            </td>
                            <td className="px-3 py-2">
                              {!r ? (
                                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                  <span className="size-1.5 rounded-full bg-muted-foreground/50" />
                                  not checked
                                </span>
                              ) : r.status === "ok" ? (
                                <span className="inline-flex items-center gap-1.5 rounded-full bg-success/15 px-2 py-1 text-[11px] font-medium text-success">
                                  <span className="size-1.5 rounded-full bg-success shadow-[0_0_8px_currentColor]" />
                                  working · {r.ms}ms
                                </span>
                              ) : r.status === "timeout" ? (
                                <span className="inline-flex items-center gap-1.5 rounded-full bg-warning/15 px-2 py-1 text-[11px] font-medium text-warning">
                                  <span className="size-1.5 rounded-full bg-warning" />
                                  timeout
                                </span>
                              ) : r.status === "expired" ? (
                                <span className="inline-flex items-center gap-1.5 rounded-full bg-orange-500/15 px-2 py-1 text-[11px] font-medium text-orange-400">
                                  <Hourglass className="size-3" />
                                  expired
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1.5 rounded-full bg-destructive/15 px-2 py-1 text-[11px] font-medium text-destructive">
                                  <span className="size-1.5 rounded-full bg-destructive" />
                                  {r.status}
                                </span>
                              )}
                            </td>
                            <td className="max-w-[220px] truncate px-3 py-2 text-[11px] text-muted-foreground">
                              {r?.detail ?? (r?.httpStatus ? `HTTP ${r.httpStatus}` : "n/a")}
                            </td>
                            <td className="px-3 py-2 text-right">
                              <div className="flex items-center justify-end gap-2">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  aria-label={`Copy ${c.name}`}
                                  onClick={() => void copyM3U(c.name, buildM3U([c]))}
                                >
                                  <Copy className="size-4" />
                                </Button>
                                <Button
                                  size="sm"
                                  variant={playing?.id === c.id ? "primary" : "secondary"}
                                  aria-label={`Play ${c.name}`}
                                  onClick={() => playLiveChannel(c)}
                                >
                                  <PlayCircle className="size-4" />
                                  Play
                                </Button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    Page {safeChannelPage} of {channelPages} · {visible.length} channels
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={safeChannelPage <= 1}
                      onClick={() => setChannelPage(safeChannelPage - 1)}
                    >
                      Prev
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={safeChannelPage >= channelPages}
                      onClick={() => setChannelPage(safeChannelPage + 1)}
                    >
                      Next
                    </Button>
                  </div>
                </div>
              </>
            )}

            {playing && (
              <div ref={playerRef}>
                <ChannelPlayer
                  channel={playing}
                  kind="live"
                  stalkerProxy={playingProxy}
                  onClose={() => {
                    setPlaying(null);
                    setPlayingProxy(null);
                  }}
                />
              </div>
            )}
          </Panel>
        </div>

        <aside className="min-w-0 space-y-5">
          <Collapsible open={savePlaylistOpen} onOpenChange={setSavePlaylistOpen} className="panel">
            <div className="p-5">
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center justify-between gap-3 text-left select-none"
                >
                  <div>
                    <h2 className="text-base font-semibold">Save playlist</h2>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Stored in this browser and exportable as an .m3u file.
                    </p>
                  </div>
                  <ChevronDown
                    className={`size-4 shrink-0 text-muted-foreground transition-transform ${
                      savePlaylistOpen ? "" : "-rotate-90"
                    }`}
                  />
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="mt-4 space-y-3">
                  <Input
                    value={playlistName}
                    onChange={(e) => setPlaylistName(e.target.value)}
                    placeholder="My sports channels"
                  />
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={workingOnly}
                      onChange={(e) => setWorkingOnly(e.target.checked)}
                      className="size-4 accent-primary"
                    />
                    Include only channels that passed validation ({stats.ok})
                  </label>
                  <div className="flex gap-2">
                    <Button variant="primary" className="flex-1" onClick={handleSave}>
                      Save
                    </Button>
                    <Button className="flex-1" onClick={exportNow}>
                      Export .m3u
                    </Button>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="w-full"
                    disabled={channels.length === 0 || draftBusy}
                    onClick={async () => {
                      if (channels.length === 0) {
                        notify("error", "Nothing to save as draft.");
                        return;
                      }
                      setDraftBusy(true);
                      try {
                        const content = buildM3U(
                          workingOnly
                            ? channels.filter((c) => checks[c.url]?.status === "ok")
                            : channels,
                        );
                        if (!content.trim()) {
                          notify("error", "No channels to save as draft.");
                          return;
                        }
                        await saveDraftFns({
                          data: {
                            name: playlistName.trim() || "Untitled draft",
                            content,
                          },
                        });
                        await loadDrafts();
                        notify("ok", "Saved as draft.");
                      } catch (e) {
                        notify("error", e instanceof Error ? e.message : "Could not save draft.");
                      } finally {
                        setDraftBusy(false);
                      }
                    }}
                  >
                    {draftBusy && <Spinner />} Save as Draft
                  </Button>
                </div>
              </CollapsibleContent>
            </div>
          </Collapsible>

          <Collapsible
            open={savedPlaylistsOpen}
            onOpenChange={setSavedPlaylistsOpen}
            className="panel"
          >
            <div className="p-5">
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center justify-between gap-3 text-left select-none"
                >
                  <div>
                    <h2 className="text-base font-semibold">Saved playlists</h2>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {saved.length} in this browser
                    </p>
                  </div>
                  <ChevronDown
                    className={`size-4 shrink-0 text-muted-foreground transition-transform ${
                      savedPlaylistsOpen ? "" : "-rotate-90"
                    }`}
                  />
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="mt-4">
                  {saved.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 py-8 text-center">
                      <Bookmark className="size-5 text-muted-foreground/60" />
                      <p className="text-sm text-muted-foreground">Nothing saved yet.</p>
                    </div>
                  ) : (
                    <ul className="space-y-3">
                      {saved.map((p) => (
                        <li
                          key={p.id}
                          className="rounded-lg border border-border bg-surface/50 p-3 transition-colors hover:border-input hover:bg-surface/80"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium">{p.name}</p>
                              <p className="text-[11px] text-muted-foreground">
                                {p.channels.length} channels ·{" "}
                                {new Date(p.createdAt).toLocaleString()}
                                {p.provider === "xtream" && " · creds saved"}
                                {p.provider === "stalker" && " · portal saved"}
                              </p>
                            </div>
                            {p.provider === "xtream" ? (
                              <Badge tone="accent">
                                <Tv className="size-3" /> Xtream
                              </Badge>
                            ) : p.provider === "stalker" ? (
                              <Badge tone="accent">
                                <Radio className="size-3" /> Stalker
                              </Badge>
                            ) : (
                              <Badge tone="accent">
                                <Globe className="size-3" /> m3u
                              </Badge>
                            )}
                          </div>
                          <div className="mt-3 flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              onClick={() =>
                                downloadFile(safeFileName(p.name, "m3u"), buildM3U(p.channels))
                              }
                            >
                              Export
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => void copyM3U(p.name, buildM3U(p.channels))}
                            >
                              Copy
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => loadSavedPlaylist(p)}>
                              Load
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                const next = window.prompt("New name", p.name);
                                if (!next) return;
                                void (async () => {
                                  try {
                                    await renameSaved({ data: { id: p.id, name: next } });
                                    await loadSaved();
                                  } catch {
                                    notify("error", "Could not rename the playlist.");
                                  }
                                })();
                              }}
                            >
                              Rename
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              onClick={() => {
                                void (async () => {
                                  try {
                                    await deleteSaved({ data: { id: p.id } });
                                    await loadSaved();
                                  } catch {
                                    notify("error", "Could not delete the playlist.");
                                  }
                                })();
                              }}
                            >
                              Delete
                            </Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </CollapsibleContent>
            </div>
          </Collapsible>

          <Panel title="Drafts" subtitle={`${drafts.length} saved`}>
            {drafts.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-8 text-center">
                <FileText className="size-5 text-muted-foreground/60" />
                <p className="text-sm text-muted-foreground">No drafts yet.</p>
              </div>
            ) : (
              <ul className="space-y-3">
                {drafts.map((d) => (
                  <li
                    key={d.id}
                    className="rounded-lg border border-border bg-surface/50 p-3 transition-colors hover:border-input hover:bg-surface/80"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{d.name}</p>
                        <p className="text-[11px] text-muted-foreground">
                          {new Date(d.updatedAt).toLocaleString()}
                        </p>
                      </div>
                      <Badge tone="muted">draft</Badge>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        onClick={() => {
                          const parsed = parseM3U(d.content);
                          const parsedChannels = parsed.channels.map((c, i) => ({
                            ...c,
                            id: `draft-${d.id}-${i}`,
                          }));
                          setChannels((prev) => {
                            if (prev.length === 0) return parsedChannels;
                            const seen = new Set(prev.map((c) => `${c.name}|${c.url}`));
                            return [
                              ...prev,
                              ...parsedChannels.filter((c) => !seen.has(`${c.name}|${c.url}`)),
                            ];
                          });
                          setSources((prev) => [
                            ...prev,
                            {
                              id: d.id,
                              label: d.name,
                              channels: parsedChannels.length,
                              errors: parsed.issues.filter((i) => i.severity === "error").length,
                            },
                          ]);
                          notify("ok", `Loaded "${d.name}" into workspace.`);
                        }}
                      >
                        Load
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={async () => {
                          try {
                            await deleteDraftFns({ data: { id: d.id } });
                            await loadDrafts();
                          } catch {
                            notify("error", "Could not delete draft.");
                          }
                        }}
                      >
                        Delete
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => downloadFile(safeFileName(d.name, "m3u"), d.content)}
                      >
                        Export
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void copyM3U(d.name, d.content)}
                      >
                        Copy
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          {allGroups.length > 0 && (
            <Collapsible open={groupExportOpen} onOpenChange={setGroupExportOpen} className="panel">
              <div className="p-5">
                <CollapsibleTrigger asChild>
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-center justify-between gap-3 text-left select-none"
                  >
                    <div>
                      <h2 className="text-base font-semibold">Export by Group</h2>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Download a separate .m3u file for every channel group.
                      </p>
                    </div>
                    <ChevronDown
                      className={`size-4 shrink-0 text-muted-foreground transition-transform ${
                        groupExportOpen ? "" : "-rotate-90"
                      }`}
                    />
                  </button>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="mt-4 flex items-center justify-between gap-3">
                    <span className="text-xs text-muted-foreground">{allGroups.length} groups</span>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={groupExportBusy}
                      onClick={() => void exportAllGroups()}
                    >
                      {groupExportBusy ? (
                        <>
                          <Spinner /> Exporting…
                        </>
                      ) : (
                        "Export all"
                      )}
                    </Button>
                  </div>
                  <ul
                    className="mt-3 space-y-2 overflow-y-auto text-sm"
                    style={{ maxHeight: `${Math.max(playerHeight, 540)}px` }}
                  >
                    {allGroups.map(([name, { total, working }]) => (
                      <li key={name} className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="truncate font-medium">{name}</p>
                          <p className="text-[11px] text-muted-foreground">
                            {total} channels · {working} working
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Badge tone="muted">{total}</Badge>
                          <Button size="sm" variant="secondary" onClick={() => exportGroup(name)}>
                            Export
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => copyGroup(name)}>
                            Copy
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </CollapsibleContent>
              </div>
            </Collapsible>
          )}
        </aside>
      </div>
    </main>
  );
}

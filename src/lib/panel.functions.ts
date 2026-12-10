import { createServerFn } from "@tanstack/react-start";
import {
  browserHeaders,
  cloudflareBlockMessage,
  describeHttpFailure,
  looksLikeCloudflare,
  playerHeaders,
  responseErrorDetail,
} from "./http";
import {
  discoverAndAuthenticateStalker,
  fetchStalkerCategories,
  fetchStalkerItvChannels,
  fetchStalkerPagedList,
  isStalkerPortalFlagEnabled,
  isStalkerStreamCredentialSafe,
  normalizeStalkerIdentity,
  normalizeStalkerMacAddress,
  normalizeStalkerPlaybackCommand,
  normalizeStalkerPortalUrl,
  packStalkerChannels,
  probeStalkerChannelCount,
  resolveStalkerArtwork,
  resolveStalkerPlayableUrl,
  resolveStalkerPlaybackUrl,
  resolveStalkerStaticPlaybackUrl,
  stalkerSessionRequest,
  type StalkerChannelRow,
  type StalkerCompactRow,
  type StalkerIdentityInput,
  type StalkerSessionState,
} from "./stalker";

export type { StalkerChannelRow, StalkerCompactRow, StalkerIdentityInput };

async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson<T = unknown>(url: URL, headers?: Record<string, string>): Promise<T> {
  const request = (extra: Record<string, string>) =>
    withTimeout(60_000, (signal) =>
      fetch(url.toString(), {
        signal,
        redirect: "follow",
        headers: { ...playerHeaders("application/json, */*"), ...extra },
      }),
    );

  let res = await request(headers ?? {});
  let text = await res.text();

  if (
    !res.ok &&
    looksLikeCloudflare(text) &&
    !cloudflareBlockMessage(text)?.includes("taken offline")
  ) {
    const retry = await request({ ...browserHeaders(), ...(headers ?? {}) });
    const retryText = await retry.text();
    if (retry.ok || !looksLikeCloudflare(retryText)) {
      res = retry;
      text = retryText;
    }
  }

  if (!res.ok) throw new Error(describeHttpFailure(res, text));
  if (!text.trim()) throw new Error("Server returned an empty body.");
  try {
    return JSON.parse(text) as T;
  } catch {
    const block = cloudflareBlockMessage(text);
    if (block) throw new Error(block);
    throw new Error(`Server returned a non-JSON response — ${responseErrorDetail(text)}`);
  }
}

// ---------------------------------------------------------------------------
// Xtream Codes API
// ---------------------------------------------------------------------------

type XtreamAuthResponse = {
  user_info?: {
    username?: string;
    status?: string;
    exp_date?: string | number;
    auth?: number;
    is_trial?: number;
    active_cons?: number;
    max_connections?: number;
    created_at?: string | number;
  };
  server_info?: { url?: string; port?: string };
};

type XtreamStream = {
  num?: number;
  name?: string;
  stream_type?: string;
  stream_id?: number;
  stream_icon?: string;
  epg_channel_id?: string;
  category_id?: string;
  category_ids?: number[];
};

function buildXtreamChannels(
  server: string,
  username: string,
  password: string,
  streams: XtreamStream[],
  categoryMap: Map<string, string>,
) {
  const base = server.replace(/\/+$/, "");
  const out: {
    id: string;
    name: string;
    url: string;
    group?: string;
    logo?: string;
    tvgId?: string;
  }[] = [];
  for (let i = 0; i < streams.length; i++) {
    const s = streams[i]!;
    if (!s.stream_id) continue;
    const streamUrl = `${base}/live/${username}/${password}/${s.stream_id}`;
    const group =
      s.category_id && categoryMap.get(String(s.category_id))
        ? categoryMap.get(String(s.category_id))!
        : Array.isArray(s.category_ids)
          ? s.category_ids.map((cid) => categoryMap.get(String(cid))).find(Boolean)
          : undefined;
    const logo = s.stream_icon?.trim() || undefined;
    const tvgId = s.epg_channel_id?.trim() || undefined;
    const name = (s.name ?? "").replace(/[\r\n]+/g, " ").trim() || `Stream ${s.stream_id}`;
    out.push({
      id: `xtream-${s.stream_id}-${i}`,
      name,
      url: streamUrl,
      ...(group ? { group } : {}),
      ...(logo ? { logo } : {}),
      ...(tvgId ? { tvgId } : {}),
    });
  }
  return out;
}

export type XtreamCompactRow = [
  id: string,
  name: string,
  url: string,
  groupIdx: number,
  logo: string,
  tvgId: string,
];

function packXtreamChannels(channels: ReturnType<typeof buildXtreamChannels>): {
  groups: string[];
  compactChannels: XtreamCompactRow[];
} {
  const groups: string[] = [];
  const groupToIdx = new Map<string, number>();
  const compactChannels: XtreamCompactRow[] = new Array(channels.length);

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
    compactChannels[i] = [ch.id, ch.name, ch.url, groupIdx, ch.logo ?? "", ch.tvgId ?? ""];
  }

  return { groups, compactChannels };
}

export const loginXtream = createServerFn({ method: "POST" })
  .validator((data: { server: string; username: string; password: string }) => {
    if (!data.server || !data.username || !data.password) {
      throw new Error("Server, username, and password are required.");
    }
    let base = data.server.trim();
    if (!/^https?:\/\//i.test(base)) base = "http://" + base;
    const url = new URL(base);
    return {
      server: url.origin,
      username: data.username.trim(),
      password: data.password.trim(),
    };
  })
  .handler(async ({ data }) => {
    const { server, username, password } = data;

    // 1. Authenticate
    const authUrl = new URL(`${server}/player_api.php`);
    authUrl.searchParams.set("username", username);
    authUrl.searchParams.set("password", password);
    const auth = await fetchJson<XtreamAuthResponse>(authUrl);
    if (auth.user_info?.status === "Disabled") {
      throw new Error("Account is disabled.");
    }

    // 2. Fetch categories
    const catUrl = new URL(`${server}/player_api.php`);
    catUrl.searchParams.set("username", username);
    catUrl.searchParams.set("password", password);
    catUrl.searchParams.set("action", "get_live_categories");
    let categories: { category_id?: string; category_name?: string }[] = [];
    try {
      categories = (await fetchJson(catUrl)) as typeof categories;
    } catch {
      // categories are optional
    }
    const categoryMap = new Map<string, string>();
    for (const c of categories) {
      if (c.category_id && c.category_name) categoryMap.set(c.category_id, c.category_name);
    }

    // 3. Fetch live streams
    const streamUrl = new URL(`${server}/player_api.php`);
    streamUrl.searchParams.set("username", username);
    streamUrl.searchParams.set("password", password);
    streamUrl.searchParams.set("action", "get_live_streams");
    const streams = (await fetchJson<XtreamStream[]>(streamUrl)) as XtreamStream[];

    if (!streams.length) {
      throw new Error("No live streams found on this account.");
    }

    // 4. Pack channels compactly to avoid Cloud Run's 32 MB HTTP response cap
    const channels = buildXtreamChannels(server, username, password, streams, categoryMap);
    const { groups, compactChannels } = packXtreamChannels(channels);
    return { finalUrl: server, count: channels.length, groups, compactChannels };
  });

export type XtreamAccountCheck = {
  ok: boolean;
  status: string;
  detail: string;
  expDate?: string;
  maxConnections?: number;
  activeConnections?: number;
};

function formatExpiry(exp: string | number | undefined): string | undefined {
  if (exp == null || exp === "") return undefined;
  const numeric =
    typeof exp === "number" ? exp : /^-?\d+(\.\d+)?$/.test(exp.trim()) ? Number(exp.trim()) : NaN;
  if (!Number.isNaN(numeric)) {
    if (numeric <= 0) return undefined;
    const ms = numeric > 1e11 ? numeric : numeric * 1000;
    try {
      return new Date(ms).toLocaleDateString();
    } catch {
      return String(exp);
    }
  }
  return String(exp).trim();
}

export const checkXtreamAccount = createServerFn({ method: "POST" })
  .validator((data: { server: string; username: string; password: string }) => {
    if (!data.server || !data.username || !data.password) {
      throw new Error("Server, username, and password are required.");
    }
    let base = data.server.trim();
    if (!/^https?:\/\//i.test(base)) base = "http://" + base;
    return {
      server: new URL(base).origin,
      username: data.username.trim(),
      password: data.password.trim(),
    };
  })
  .handler(async ({ data }): Promise<XtreamAccountCheck> => {
    const { server, username, password } = data;
    const api = new URL(`${server}/player_api.php`);
    api.searchParams.set("username", username);
    api.searchParams.set("password", password);

    let json: XtreamAuthResponse;
    try {
      json = await fetchJson<XtreamAuthResponse>(api);
    } catch (e) {
      const reason = e instanceof Error ? e.message : "network error";
      return {
        ok: false,
        status: "unreachable",
        detail: `Could not reach the server (${reason}).`,
      };
    }

    const info = json.user_info;
    if (!info) {
      return { ok: false, status: "invalid", detail: "The server did not return user info." };
    }

    const statusRaw = (info.status || "").toString();
    const authOk = info.auth !== undefined ? Number(info.auth) === 1 : true;
    const statusActive =
      /active|enabled|ok\b|paid/i.test(statusRaw) &&
      !/(disabled|expired|banned|not paid|no such|error)/i.test(statusRaw);

    const expDate = formatExpiry(info.exp_date);
    const maxConnections = info.max_connections;
    const activeConnections = info.active_cons;

    const parts: string[] = [];
    if (statusRaw) parts.push(statusRaw);
    if (expDate) parts.push(`expires ${expDate}`);
    if (maxConnections != null) parts.push(`max ${maxConnections} conn`);
    if (activeConnections != null) parts.push(`${activeConnections} active`);

    const ok = authOk && statusActive;
    return {
      ok,
      status: statusRaw || (authOk ? "OK" : "Bad credentials"),
      detail: parts.join(" · ") || (authOk ? "Credentials accepted." : "Invalid credentials."),
      ...(expDate ? { expDate } : {}),
      ...(maxConnections != null ? { maxConnections } : {}),
      ...(activeConnections != null ? { activeConnections } : {}),
    };
  });

// ---------------------------------------------------------------------------
// Stalker Portal API — aligned with 4gray/iptvnator
// ---------------------------------------------------------------------------

function clean(value: string | undefined | null): string {
  return typeof value === "string" ? value.trim() : "";
}

type StalkerSessionInput = {
  server: string;
  mac: string;
  token?: string;
  isFullStalkerPortal?: boolean;
} & StalkerIdentityInput;

function validateStalkerInput<T extends StalkerSessionInput>(data: T) {
  if (!data.server || !data.mac) {
    throw new Error("Server URL and MAC address are required.");
  }
  const mac = normalizeStalkerMacAddress(data.mac);
  if (!mac) {
    throw new Error("Enter a valid MAC address (e.g. 00:1A:79:XX:XX:XX).");
  }
  const server = normalizeStalkerPortalUrl(data.server);
  return {
    server,
    mac,
    token: clean(data.token),
    ...(typeof data.isFullStalkerPortal === "boolean"
      ? { isFullStalkerPortal: data.isFullStalkerPortal }
      : {}),
    serialNumber: clean(data.serialNumber),
    deviceId1: clean(data.deviceId1),
    deviceId2: clean(data.deviceId2),
    signature1: clean(data.signature1),
    signature2: clean(data.signature2),
    username: clean(data.username),
    password: typeof data.password === "string" ? data.password : "",
  };
}

async function resolveOrReuseStalkerSession(
  data: ReturnType<typeof validateStalkerInput>,
): Promise<StalkerSessionState> {
  const looksLikeEndpoint = /\.php$/i.test(new URL(data.server).pathname);
  const canReuse = looksLikeEndpoint && (data.isFullStalkerPortal === false || Boolean(data.token));

  if (canReuse) {
    const credentials =
      data.username || data.password
        ? {
            ...(data.username ? { username: data.username } : {}),
            ...(data.password ? { password: data.password } : {}),
          }
        : undefined;
    return {
      endpoint: data.server,
      mac: data.mac,
      isFullStalkerPortal: data.isFullStalkerPortal ?? Boolean(data.token),
      token: data.token,
      identity: normalizeStalkerIdentity(data),
      ...(credentials ? { credentials } : {}),
    };
  }

  return discoverAndAuthenticateStalker(data.server, data.mac, data);
}

export const loginStalker = createServerFn({ method: "POST" })
  .validator((data: { server: string; mac: string } & StalkerIdentityInput) =>
    validateStalkerInput(data),
  )
  .handler(async ({ data }) => {
    const session = await discoverAndAuthenticateStalker(data.server, data.mac, data);
    const categoryMap = await fetchStalkerCategories(session, "itv");
    const channels = await fetchStalkerItvChannels(session, categoryMap);

    if (channels.length === 0) {
      throw new Error("Portal accepted the MAC address but returned no live channels.");
    }

    const { groups, compactChannels } = packStalkerChannels(channels);
    return {
      finalUrl: session.endpoint,
      count: channels.length,
      token: session.token,
      isFullStalkerPortal: session.isFullStalkerPortal,
      groups,
      compactChannels,
    };
  });

export const checkStalkerAccount = createServerFn({ method: "POST" })
  .validator((data: { server: string; mac: string } & StalkerIdentityInput) =>
    validateStalkerInput(data),
  )
  .handler(async ({ data }) => {
    const session = await discoverAndAuthenticateStalker(data.server, data.mac, data);
    const count = await probeStalkerChannelCount(session);
    return {
      ok: count > 0,
      count,
      finalUrl: session.endpoint,
      isFullStalkerPortal: session.isFullStalkerPortal,
    };
  });

export const resolveStalkerStream = createServerFn({ method: "POST" })
  .validator(
    (
      data: StalkerSessionInput & {
        cmd: string;
        type?: "itv" | "vod" | "series";
        movieId?: string;
        hasFiles?: boolean;
        seriesEpisode?: number;
        useHttpTmpLink?: boolean;
        useLoadBalancing?: boolean;
      },
    ) => {
      const base = validateStalkerInput(data);
      const cmd = clean(data.cmd);
      if (!cmd) throw new Error("A Stalker stream command is required.");
      const type = data.type === "vod" || data.type === "series" ? data.type : ("itv" as const);
      return {
        ...base,
        cmd,
        type,
        movieId: clean(data.movieId),
        hasFiles: Boolean(data.hasFiles),
        ...(typeof data.seriesEpisode === "number" ? { seriesEpisode: data.seriesEpisode } : {}),
        ...(typeof data.useHttpTmpLink === "boolean"
          ? { useHttpTmpLink: data.useHttpTmpLink }
          : {}),
        ...(typeof data.useLoadBalancing === "boolean"
          ? { useLoadBalancing: data.useLoadBalancing }
          : {}),
      };
    },
  )
  .handler(async ({ data }) => {
    // Check if the command is already a static HTTP URL that does not need create_link.
    if (data.seriesEpisode === undefined && !data.hasFiles) {
      const staticUrl = resolveStalkerStaticPlaybackUrl(
        {
          ...(data.useHttpTmpLink !== undefined ? { use_http_tmp_link: data.useHttpTmpLink } : {}),
          ...(data.useLoadBalancing !== undefined
            ? { use_load_balancing: data.useLoadBalancing }
            : {}),
        },
        data.cmd,
      );
      if (staticUrl) {
        return {
          url: staticUrl,
          token: data.token,
          endpoint: data.server,
          isFullStalkerPortal: data.isFullStalkerPortal ?? Boolean(data.token),
          requiresHeaders: isStalkerStreamCredentialSafe(data.server, staticUrl),
        };
      }
    }

    const session = await resolveOrReuseStalkerSession(data);
    const resolved = await resolveStalkerPlayableUrl(session, {
      type: data.type,
      cmd: data.cmd,
      ...(data.movieId ? { movieId: data.movieId } : {}),
      ...(data.hasFiles ? { hasFiles: data.hasFiles } : {}),
      ...(data.seriesEpisode !== undefined ? { seriesEpisode: data.seriesEpisode } : {}),
    });

    return {
      url: resolved.url,
      token: resolved.token,
      endpoint: session.endpoint,
      isFullStalkerPortal: session.isFullStalkerPortal,
      requiresHeaders: resolved.requiresHeaders,
    };
  });

// ---------------------------------------------------------------------------
// VOD / Series (Xtream + Stalker)
// ---------------------------------------------------------------------------

export type VodItem = {
  id: string;
  name: string;
  url: string;
  group?: string;
  logo?: string;
  tvgId?: string;
  stalkerCmd?: string;
  stalkerMovieId?: string;
  stalkerHasFiles?: boolean;
};

export type SeriesEpisode = {
  id: string;
  name: string;
  url: string;
  logo?: string;
  stalkerCmd?: string;
  stalkerSeriesEpisode?: number;
};

export type SeriesSeason = {
  season: number;
  name: string;
  episodes: SeriesEpisode[];
};

export type SeriesItem = {
  id: string;
  name: string;
  group?: string;
  logo?: string;
  seasons: SeriesSeason[];
  stalkerOrigin?: "vod" | "series";
};

function groupName(
  categoryId: unknown,
  genreIds: unknown,
  map: Map<string, string>,
): string | undefined {
  if (categoryId != null && String(categoryId).trim()) {
    const found = map.get(String(categoryId).trim());
    if (found) return found;
  }
  if (Array.isArray(genreIds)) {
    for (const g of genreIds) {
      const n = map.get(String(g));
      if (n) return n;
    }
  }
  return undefined;
}

function readRawCmd(row: Record<string, unknown>): string {
  if (typeof row["cmd"] === "string" && row["cmd"].trim()) return row["cmd"].trim();
  const cmds = row["cmds"];
  if (Array.isArray(cmds)) {
    for (const item of cmds) {
      if (typeof item === "string" && item.trim()) return item.trim();
      if (item && typeof item === "object") {
        const u = (item as { url?: unknown; cmd?: unknown }).url ?? (item as { cmd?: unknown }).cmd;
        if (typeof u === "string" && u.trim()) return u.trim();
      }
    }
  }
  return "";
}

export const fetchXtreamVod = createServerFn({ method: "POST" })
  .validator((data: { server: string; username: string; password: string }) => {
    if (!data.server || !data.username || !data.password) {
      throw new Error("Server, username, and password are required.");
    }
    let base = data.server.trim();
    if (!/^https?:\/\//i.test(base)) base = "http://" + base;
    return {
      server: new URL(base).origin,
      username: data.username.trim(),
      password: data.password.trim(),
    };
  })
  .handler(async ({ data }) => {
    const { server, username, password } = data;
    const playerUrl = (action: string) => {
      const u = new URL(`${server}/player_api.php`);
      u.searchParams.set("username", username);
      u.searchParams.set("password", password);
      u.searchParams.set("action", action);
      return u;
    };

    type Cat = { category_id?: string; category_name?: string };
    type VStream = {
      stream_id?: number;
      name?: string;
      stream_icon?: string;
      category_id?: string;
      container_extension?: string;
    };
    type SItem = {
      series_id?: number;
      name?: string;
      series_name?: string;
      cover?: string;
      category_id?: string;
    };

    const movies: VodItem[] = [];
    const series: SeriesItem[] = [];

    // VOD categories + streams
    const catMap = new Map<string, string>();
    try {
      const cats = (await fetchJson<Cat[]>(playerUrl("get_vod_categories"))) as Cat[];
      for (const c of cats)
        if (c.category_id && c.category_name) catMap.set(c.category_id, c.category_name);
    } catch {
      // optional
    }
    try {
      const streams = (await fetchJson<VStream[]>(playerUrl("get_vod_streams"))) as VStream[];
      for (const s of streams) {
        if (!s.stream_id) continue;
        const ext = s.container_extension ? `.${s.container_extension}` : "";
        const group = s.category_id ? catMap.get(s.category_id) : undefined;
        movies.push({
          id: String(s.stream_id),
          name: s.name || `Movie ${s.stream_id}`,
          url: `${server}/movie/${username}/${password}/${s.stream_id}${ext}`,
          ...(group ? { group } : {}),
          ...(s.stream_icon ? { logo: s.stream_icon } : {}),
        });
      }
    } catch {
      // optional
    }

    // Series categories + list
    const scatMap = new Map<string, string>();
    try {
      const cats = (await fetchJson<Cat[]>(playerUrl("get_series_categories"))) as Cat[];
      for (const c of cats)
        if (c.category_id && c.category_name) scatMap.set(c.category_id, c.category_name);
    } catch {
      // optional
    }
    try {
      const list = (await fetchJson<SItem[]>(playerUrl("get_series"))) as SItem[];
      for (const s of list) {
        if (!s.series_id) continue;
        const group = s.category_id ? scatMap.get(s.category_id) : undefined;
        series.push({
          id: String(s.series_id),
          name: s.name || s.series_name || `Series ${s.series_id}`,
          ...(group ? { group } : {}),
          ...(s.cover ? { logo: s.cover } : {}),
          seasons: [],
        });
      }
    } catch {
      // optional
    }

    return { movies, series };
  });

export const fetchXtreamSeriesEpisodes = createServerFn({ method: "POST" })
  .validator((data: { server: string; username: string; password: string; seriesId: string }) => {
    if (!data.server || !data.username || !data.password || !data.seriesId) {
      throw new Error("Server, username, password, and series id are required.");
    }
    let base = data.server.trim();
    if (!/^https?:\/\//i.test(base)) base = "http://" + base;
    return {
      server: new URL(base).origin,
      username: data.username.trim(),
      password: data.password.trim(),
      seriesId: data.seriesId,
    };
  })
  .handler(async ({ data }) => {
    const { server, username, password, seriesId } = data;
    const u = new URL(`${server}/player_api.php`);
    u.searchParams.set("username", username);
    u.searchParams.set("password", password);
    u.searchParams.set("action", "get_series_info");
    u.searchParams.set("series_id", seriesId);
    const info = (await fetchJson(u)) as {
      episodes?: Record<string, { id?: number; title?: string; container_extension?: string }[]>;
    };
    const raw = info.episodes ?? {};
    const seasons: SeriesSeason[] = Object.entries(raw)
      .map(([seasonNum, eps]) => {
        const list = Array.isArray(eps) ? eps : [];
        const episodes: SeriesEpisode[] = list
          .map((e) => {
            if (!e.id) return null;
            return {
              id: String(e.id),
              name: e.title || `Episode ${e.id}`,
              url: `${server}/series/${username}/${password}/${e.id}.${e.container_extension || "mkv"}`,
            };
          })
          .filter((e): e is SeriesEpisode => e !== null);
        return { season: Number(seasonNum) || 1, name: `Season ${seasonNum}`, episodes };
      })
      .filter((s) => s.episodes.length > 0);
    return { seriesId, seasons };
  });

export const fetchStalkerVod = createServerFn({ method: "POST" })
  .validator((data: StalkerSessionInput) => validateStalkerInput(data))
  .handler(async ({ data }) => {
    const session = await resolveOrReuseStalkerSession(data);

    const movies: VodItem[] = [];
    const series: SeriesItem[] = [];
    const seenSeries = new Set<string>();

    const vodCategories = await fetchStalkerCategories(session, "vod");
    try {
      const items = await fetchStalkerPagedList(session, "vod", {}, 30);
      for (const m of items) {
        const id = m["id"] != null ? String(m["id"]).trim() : "";
        const name =
          (typeof m["name"] === "string" && m["name"].trim()) ||
          (typeof m["o_name"] === "string" && m["o_name"].trim()) ||
          `Movie ${id}`.trim();
        const group = groupName(m["category_id"], m["genres"], vodCategories);
        const logo = resolveStalkerArtwork(
          session.endpoint,
          m["cover"],
          m["cover_big"],
          m["screenshot_uri"],
          m["logo"],
          m["poster_url"],
        );

        // Some Ministra/Stalker portals store series inside `type=vod` with `is_series=1`.
        if (isStalkerPortalFlagEnabled(m["is_series"])) {
          const sid = id || name;
          if (!seenSeries.has(sid)) {
            seenSeries.add(sid);
            series.push({
              id: sid,
              name,
              ...(group ? { group } : {}),
              ...(logo ? { logo } : {}),
              seasons: [],
              stalkerOrigin: "vod",
            });
          }
          continue;
        }

        const cmd = readRawCmd(m);
        if (!cmd) continue;
        const url = resolveStalkerPlaybackUrl(session.endpoint, cmd, cmd);
        if (!url) continue;
        movies.push({
          id: id || url,
          name,
          url,
          ...(group ? { group } : {}),
          ...(logo ? { logo } : {}),
          stalkerCmd: cmd,
          ...(id ? { stalkerMovieId: id } : {}),
          ...(m["has_files"] !== undefined ? { stalkerHasFiles: true } : {}),
        });
      }
    } catch {
      // optional
    }

    const seriesCategories = await fetchStalkerCategories(session, "series");
    try {
      const items = await fetchStalkerPagedList(session, "series", {}, 30);
      for (const s of items) {
        const id = s["id"] != null ? String(s["id"]).trim() : "";
        const name =
          (typeof s["name"] === "string" && s["name"].trim()) ||
          (typeof s["o_name"] === "string" && s["o_name"].trim()) ||
          `Series ${id}`.trim();
        const sid = id || name;
        if (seenSeries.has(sid)) continue;
        seenSeries.add(sid);

        const group = groupName(s["category_id"], s["genres"], seriesCategories);
        const logo = resolveStalkerArtwork(
          session.endpoint,
          s["cover"],
          s["cover_big"],
          s["screenshot_uri"],
          s["logo"],
          s["poster_url"],
        );

        const seasonMap = new Map<number, SeriesEpisode[]>();
        const embeddedSeries = s["series"];
        const baseCmd = readRawCmd(s);

        if (Array.isArray(embeddedSeries)) {
          for (const e of embeddedSeries) {
            if (typeof e === "number" || typeof e === "string") {
              const epNum = Number(e);
              if (!Number.isFinite(epNum) || !baseCmd) continue;
              const list = seasonMap.get(1) ?? [];
              list.push({
                id: `${sid}-s1-e${epNum}`,
                name: `Episode ${epNum}`,
                url: resolveStalkerPlaybackUrl(session.endpoint, baseCmd, baseCmd),
                stalkerCmd: baseCmd,
                stalkerSeriesEpisode: epNum,
              });
              seasonMap.set(1, list);
            } else if (e && typeof e === "object") {
              const rec = e as Record<string, unknown>;
              const epCmd = readRawCmd(rec) || baseCmd;
              if (!epCmd) continue;
              const url = resolveStalkerPlaybackUrl(session.endpoint, epCmd, epCmd);
              if (!url) continue;
              const seasonNum = Number(rec["season"] ?? 1) || 1;
              const list = seasonMap.get(seasonNum) ?? [];
              list.push({
                id: String(rec["id"] ?? `${sid}-${seasonNum}-${list.length + 1}`),
                name:
                  (typeof rec["name"] === "string" && rec["name"].trim()) ||
                  `Episode ${list.length + 1}`,
                url,
                stalkerCmd: epCmd,
              });
              seasonMap.set(seasonNum, list);
            }
          }
        }

        series.push({
          id: sid,
          name,
          ...(group ? { group } : {}),
          ...(logo ? { logo } : {}),
          seasons: [...seasonMap.entries()]
            .map(([season, episodes]) => ({ season, name: `Season ${season}`, episodes }))
            .sort((a, b) => a.season - b.season),
          stalkerOrigin: "series",
        });
      }
    } catch {
      // optional
    }

    return {
      movies,
      series,
      token: session.token,
      endpoint: session.endpoint,
      isFullStalkerPortal: session.isFullStalkerPortal,
    };
  });

export const fetchStalkerSeriesEpisodes = createServerFn({ method: "POST" })
  .validator(
    (
      data: StalkerSessionInput & {
        seriesId: string;
        origin?: "vod" | "series";
      },
    ) => {
      const base = validateStalkerInput(data);
      const seriesId = clean(data.seriesId);
      if (!seriesId) throw new Error("Series id is required.");
      return {
        ...base,
        seriesId,
        origin: data.origin === "vod" ? ("vod" as const) : ("series" as const),
      };
    },
  )
  .handler(async ({ data }) => {
    const session = await resolveOrReuseStalkerSession(data);
    const type = data.origin;
    const movieId = type === "vod" ? data.seriesId : data.seriesId.split(":")[0] || data.seriesId;

    const seasonRows = await fetchStalkerPagedList(session, type, { movie_id: movieId }, 5);
    const seasons: SeriesSeason[] = [];

    for (let idx = 0; idx < seasonRows.length; idx++) {
      const sRow = seasonRows[idx]!;
      const seasonNum = Number(sRow["season_number"] ?? sRow["season"] ?? idx + 1) || idx + 1;
      const seasonName =
        (typeof sRow["name"] === "string" && sRow["name"].trim()) || `Season ${seasonNum}`;
      const episodes: SeriesEpisode[] = [];

      if (type === "vod" && sRow["is_season"] === true && sRow["id"] != null) {
        const epRes = await stalkerSessionRequest(session, {
          type: "vod",
          action: "get_ordered_list",
          movie_id: String(sRow["video_id"] ?? movieId),
          season_id: String(sRow["id"]),
          p: 1,
        });
        const epJs = (epRes.json as { js?: { data?: unknown[] } | unknown[] } | undefined)?.js;
        const epRows = Array.isArray(epJs)
          ? epJs
          : epJs && typeof epJs === "object" && Array.isArray(epJs.data)
            ? epJs.data
            : [];
        for (let eIdx = 0; eIdx < epRows.length; eIdx++) {
          const ep = epRows[eIdx] as Record<string, unknown>;
          const epCmd = readRawCmd(ep);
          if (!epCmd) continue;
          const url = resolveStalkerPlaybackUrl(session.endpoint, epCmd, epCmd);
          if (!url) continue;
          episodes.push({
            id: String(ep["id"] ?? `${data.seriesId}-${seasonNum}-${eIdx + 1}`),
            name:
              (typeof ep["name"] === "string" && ep["name"].trim()) ||
              `Episode ${ep["series_number"] ?? eIdx + 1}`,
            url,
            stalkerCmd: epCmd,
          });
        }
      } else if (Array.isArray(sRow["series"])) {
        const cmd = readRawCmd(sRow);
        const url = cmd
          ? resolveStalkerPlaybackUrl(session.endpoint, cmd, cmd)
          : normalizeStalkerPlaybackCommand(cmd);
        for (const epVal of sRow["series"] as unknown[]) {
          const epNum = Number(epVal);
          if (!Number.isFinite(epNum) || !cmd) continue;
          episodes.push({
            id: `${data.seriesId}-s${seasonNum}-e${epNum}`,
            name: `Episode ${epNum}`,
            url: url || cmd,
            stalkerCmd: cmd,
            stalkerSeriesEpisode: epNum,
          });
        }
      }

      if (episodes.length > 0) {
        seasons.push({ season: seasonNum, name: seasonName, episodes });
      }
    }

    seasons.sort((a, b) => a.season - b.season);
    return { seriesId: data.seriesId, seasons, token: session.token };
  });

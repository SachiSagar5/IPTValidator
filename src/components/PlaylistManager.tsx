import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowDownAZ,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Code2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderInput,
  FolderPlus,
  GitMerge,
  Layers,
  Pencil,
  PlayCircle,
  Plus,
  Save,
  Search,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from "lucide-react";

import { Button, Input, Spinner, Textarea } from "@/components/ui/primitives";
import { buildM3U, parseM3U, type Channel } from "@/lib/m3u";
import type { ChannelCheck } from "@/lib/m3u.functions";
import { copyToClipboard, downloadFile, safeFileName } from "@/lib/playlist-store";
import { cn } from "@/lib/utils";

const UNGROUPED_KEY = "__ungrouped__";
const UNGROUPED_LABEL = "Ungrouped";
const ALL_GROUPS_KEY = "__all__";
const PAGE_SIZE = 50;
const STREAM_URL_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/.+$/;

type ManagerSnapshot = {
  channels: Channel[];
  customGroups: string[];
  groupOrder: string[];
  excludedGroups: string[];
};

type GroupEntry = {
  key: string;
  label: string;
  total: number;
  working: number;
  excluded: boolean;
  isUngrouped: boolean;
};

type ChannelDraft = {
  name: string;
  url: string;
  group: string;
  tvgId: string;
  logo: string;
  duration: string;
};

function groupKeyOf(group: string | undefined): string {
  const trimmed = (group ?? "").trim();
  return trimmed ? trimmed : UNGROUPED_KEY;
}

function groupLabelOf(key: string): string {
  return key === UNGROUPED_KEY ? UNGROUPED_LABEL : key;
}

function normalizeGroupForExactMatch(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

function makeChannelId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `mgr-${crypto.randomUUID()}`;
  }
  return `mgr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toChannelWithGroup(ch: Channel, nextGroupKey: string): Channel {
  if (nextGroupKey === UNGROUPED_KEY) {
    const { group: _removed, ...rest } = ch;
    return rest;
  }
  return { ...ch, group: nextGroupKey };
}

function reorderChannelsByGroupOrder(list: Channel[], order: string[]): Channel[] {
  const buckets = new Map<string, Channel[]>();
  for (const ch of list) {
    const key = groupKeyOf(ch.group);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(ch);
    else buckets.set(key, [ch]);
  }
  const ordered: Channel[] = [];
  const emitted = new Set<string>();
  for (const key of order) {
    const bucket = buckets.get(key);
    if (bucket) {
      ordered.push(...bucket);
      emitted.add(key);
    }
  }
  for (const [key, bucket] of buckets) {
    if (!emitted.has(key)) ordered.push(...bucket);
  }
  return ordered;
}

export function PlaylistManager({
  channels,
  onChangeChannels,
  checks,
  playlistName,
  onChangePlaylistName,
  onPlayChannel,
  playingId,
  onSavePlaylist,
  onGoToImport,
  onNotify,
}: {
  channels: Channel[];
  onChangeChannels: (next: Channel[]) => void;
  checks: Record<string, ChannelCheck>;
  playlistName: string;
  onChangePlaylistName: (name: string) => void;
  onPlayChannel: (channel: Channel) => void;
  playingId?: string;
  onSavePlaylist: (name: string, channels: Channel[]) => Promise<void>;
  onGoToImport: () => void;
  onNotify: (tone: "ok" | "error", text: string) => void;
}) {
  // Custom empty groups, ordering, exclusion, and undo history
  const [customGroups, setCustomGroups] = useState<string[]>([]);
  const [groupOrder, setGroupOrder] = useState<string[]>([]);
  const [excludedGroups, setExcludedGroups] = useState<string[]>([]);
  const [undoStack, setUndoStack] = useState<ManagerSnapshot[]>([]);

  // Group pane UI state
  const [activeGroupKey, setActiveGroupKey] = useState<string>(ALL_GROUPS_KEY);
  const [groupSearch, setGroupSearch] = useState("");
  const [selectedGroupKeys, setSelectedGroupKeys] = useState<string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [quickMergeKey, setQuickMergeKey] = useState<string | null>(null);
  const [quickMergeTarget, setQuickMergeTarget] = useState("");
  const [mergeTargetName, setMergeTargetName] = useState("");
  const [mergeDedupe, setMergeDedupe] = useState(false);

  // Channel pane UI state
  const [channelSearch, setChannelSearch] = useState("");
  const [workingOnlyView, setWorkingOnlyView] = useState(false);
  const [channelPage, setChannelPage] = useState(1);
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [moveTargetGroup, setMoveTargetGroup] = useState("");
  const [addingChannel, setAddingChannel] = useState(false);
  const [addDraft, setAddDraft] = useState<ChannelDraft>({
    name: "",
    url: "",
    group: "",
    tvgId: "",
    logo: "",
    duration: "-1",
  });
  const [pastingM3u, setPastingM3u] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [editingChannelId, setEditingChannelId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ChannelDraft>({
    name: "",
    url: "",
    group: "",
    tvgId: "",
    logo: "",
    duration: "-1",
  });

  // Final M3U generator state
  const [epgUrl, setEpgUrl] = useState("");
  const [exportExcludeHidden, setExportExcludeHidden] = useState(true);
  const [exportWorkingOnly, setExportWorkingOnly] = useState(false);
  const [exportDedupeUrls, setExportDedupeUrls] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [showFullPreview, setShowFullPreview] = useState(false);
  const [savingLibrary, setSavingLibrary] = useState(false);

  const hasCheckedChannels = useMemo(() => Object.keys(checks).length > 0, [checks]);

  // Build ordered group directory from loaded channels + user-created empty groups
  const groups = useMemo<GroupEntry[]>(() => {
    const counts = new Map<string, { total: number; working: number }>();
    const discoveredOrder: string[] = [];

    for (const c of channels) {
      const key = groupKeyOf(c.group);
      let entry = counts.get(key);
      if (!entry) {
        entry = { total: 0, working: 0 };
        counts.set(key, entry);
        discoveredOrder.push(key);
      }
      entry.total += 1;
      if (checks[c.url]?.status === "ok") entry.working += 1;
    }

    for (const cg of customGroups) {
      const key = groupKeyOf(cg);
      if (!counts.has(key)) {
        counts.set(key, { total: 0, working: 0 });
        discoveredOrder.push(key);
      }
    }

    const excludedSet = new Set(excludedGroups);
    const orderedKeys: string[] = [];
    const seen = new Set<string>();

    for (const key of groupOrder) {
      if (counts.has(key) && !seen.has(key)) {
        orderedKeys.push(key);
        seen.add(key);
      }
    }
    for (const key of discoveredOrder) {
      if (!seen.has(key)) {
        orderedKeys.push(key);
        seen.add(key);
      }
    }

    return orderedKeys.map((key) => {
      const stat = counts.get(key) ?? { total: 0, working: 0 };
      return {
        key,
        label: groupLabelOf(key),
        total: stat.total,
        working: stat.working,
        excluded: excludedSet.has(key),
        isUngrouped: key === UNGROUPED_KEY,
      };
    });
  }, [channels, checks, customGroups, excludedGroups, groupOrder]);

  // Detect case/whitespace duplicate groups for 1-click exact cleanup
  const duplicateGroupClusters = useMemo(() => {
    const byNorm = new Map<string, string[]>();
    for (const g of groups) {
      if (g.isUngrouped) continue;
      const norm = normalizeGroupForExactMatch(g.label);
      const list = byNorm.get(norm) ?? [];
      list.push(g.key);
      byNorm.set(norm, list);
    }
    return [...byNorm.values()].filter((keys) => keys.length > 1);
  }, [groups]);

  // Keep activeGroupKey valid if groups change
  useEffect(() => {
    if (activeGroupKey === ALL_GROUPS_KEY) return;
    if (!groups.some((g) => g.key === activeGroupKey)) {
      setActiveGroupKey(groups[0]?.key ?? ALL_GROUPS_KEY);
    }
  }, [activeGroupKey, groups]);

  // Default merge target name when multi-selecting groups
  useEffect(() => {
    if (selectedGroupKeys.length >= 2) {
      const firstKey = selectedGroupKeys[0];
      if (firstKey && !mergeTargetName.trim()) {
        setMergeTargetName(firstKey === UNGROUPED_KEY ? "Merged Group" : firstKey);
      }
    } else if (selectedGroupKeys.length < 2) {
      setMergeTargetName("");
    }
  }, [selectedGroupKeys, mergeTargetName]);

  // Filter visible groups
  const visibleGroups = useMemo(() => {
    const q = groupSearch.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter((g) => g.label.toLowerCase().includes(q));
  }, [groups, groupSearch]);

  // Active group channels
  const activeGroupEntry = useMemo(
    () => groups.find((g) => g.key === activeGroupKey) ?? null,
    [groups, activeGroupKey],
  );

  const activeChannels = useMemo(() => {
    const q = channelSearch.trim().toLowerCase();
    return channels.filter((c) => {
      if (activeGroupKey !== ALL_GROUPS_KEY && groupKeyOf(c.group) !== activeGroupKey) {
        return false;
      }
      if (workingOnlyView && checks[c.url]?.status !== "ok") return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.url.toLowerCase().includes(q) ||
        (c.group ?? "").toLowerCase().includes(q) ||
        (c.tvgId ?? "").toLowerCase().includes(q)
      );
    });
  }, [activeGroupKey, channelSearch, channels, checks, workingOnlyView]);

  const totalChannelPages = Math.max(1, Math.ceil(activeChannels.length / PAGE_SIZE));
  const safeChannelPage = Math.min(channelPage, totalChannelPages);
  const pagedChannels = useMemo(
    () => activeChannels.slice((safeChannelPage - 1) * PAGE_SIZE, safeChannelPage * PAGE_SIZE),
    [activeChannels, safeChannelPage],
  );

  useEffect(() => {
    setChannelPage(1);
    setSelectedChannelIds([]);
    setEditingChannelId(null);
  }, [activeGroupKey, channelSearch, workingOnlyView]);

  // Build final ordered & filtered channel list for M3U export
  const finalExport = useMemo(() => {
    const excludedSet = new Set(excludedGroups);
    const byGroup = new Map<string, Channel[]>();
    let skippedHidden = 0;
    let skippedNonWorking = 0;
    let skippedDupes = 0;

    for (const c of channels) {
      const key = groupKeyOf(c.group);
      if (exportExcludeHidden && excludedSet.has(key)) {
        skippedHidden += 1;
        continue;
      }
      if (exportWorkingOnly && checks[c.url]?.status !== "ok") {
        skippedNonWorking += 1;
        continue;
      }
      const arr = byGroup.get(key) ?? [];
      arr.push(c);
      byGroup.set(key, arr);
    }

    const ordered: Channel[] = [];
    const seenUrls = new Set<string>();
    const includedGroupKeys = new Set<string>();

    const emitGroup = (key: string) => {
      const list = byGroup.get(key);
      if (!list) return;
      for (const ch of list) {
        if (exportDedupeUrls) {
          const normUrl = ch.url.trim();
          if (seenUrls.has(normUrl)) {
            skippedDupes += 1;
            continue;
          }
          seenUrls.add(normUrl);
        }
        ordered.push(ch);
        includedGroupKeys.add(key);
      }
    };

    for (const g of groups) {
      emitGroup(g.key);
    }
    for (const key of byGroup.keys()) {
      if (!includedGroupKeys.has(key)) emitGroup(key);
    }

    const m3uText = buildM3U(ordered, epgUrl.trim() ? { epgUrl: epgUrl.trim() } : undefined);
    const byteSize = new TextEncoder().encode(m3uText).length;

    return {
      channels: ordered,
      groupCount: includedGroupKeys.size,
      m3uText,
      byteSize,
      skippedHidden,
      skippedNonWorking,
      skippedDupes,
    };
  }, [
    channels,
    checks,
    epgUrl,
    excludedGroups,
    exportDedupeUrls,
    exportExcludeHidden,
    exportWorkingOnly,
    groups,
  ]);

  const previewLines = useMemo(() => {
    if (!showPreview) return { text: "", totalLines: 0, truncated: false };
    const lines = finalExport.m3uText.split("\n");
    const maxLines = 120;
    const truncated = !showFullPreview && lines.length > maxLines;
    return {
      text: truncated ? lines.slice(0, maxLines).join("\n") : finalExport.m3uText,
      totalLines: lines.length,
      truncated,
    };
  }, [finalExport.m3uText, showFullPreview, showPreview]);

  // ── Mutation helpers with Undo ─────────────────────────────────────────

  function pushUndo() {
    setUndoStack((prev) => [
      ...prev.slice(-19),
      {
        channels,
        customGroups,
        groupOrder: groups.map((g) => g.key),
        excludedGroups,
      },
    ]);
  }

  function handleUndo() {
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    setUndoStack((prev) => prev.slice(0, -1));
    onChangeChannels(last.channels);
    setCustomGroups(last.customGroups);
    setGroupOrder(last.groupOrder);
    setExcludedGroups(last.excludedGroups);
    setSelectedGroupKeys([]);
    setSelectedChannelIds([]);
    setEditingChannelId(null);
    onNotify("ok", "Reverted last playlist edit.");
  }

  // ── Group Operations ───────────────────────────────────────────────────

  function handleCreateGroup() {
    const name = newGroupName.trim();
    if (!name) {
      onNotify("error", "Enter a group name first.");
      return;
    }
    const existing = groups.find(
      (g) => !g.isUngrouped && g.key.toLowerCase() === name.toLowerCase(),
    );
    if (existing) {
      setActiveGroupKey(existing.key);
      setCreatingGroup(false);
      setNewGroupName("");
      onNotify("ok", `Switched to existing group "${existing.label}".`);
      return;
    }
    pushUndo();
    const currentOrder = groups.map((g) => g.key);
    setCustomGroups((prev) => [...prev, name]);
    setGroupOrder([...currentOrder, name]);
    setActiveGroupKey(name);
    setCreatingGroup(false);
    setNewGroupName("");
    onNotify("ok", `Created group "${name}".`);
  }

  function handleRenameGroup(oldKey: string, rawNextName: string) {
    const nextName = rawNextName.trim();
    if (!nextName) {
      onNotify("error", "Group name cannot be empty.");
      return;
    }
    if (nextName === oldKey) {
      setRenamingKey(null);
      return;
    }

    pushUndo();
    const nextChannels = channels.map((c) =>
      groupKeyOf(c.group) === oldKey ? toChannelWithGroup(c, nextName) : c,
    );
    onChangeChannels(nextChannels);

    const currentOrder = groups.map((g) => g.key);
    const mergedIntoExisting = currentOrder.includes(nextName);
    setGroupOrder(
      mergedIntoExisting
        ? currentOrder.filter((k) => k !== oldKey)
        : currentOrder.map((k) => (k === oldKey ? nextName : k)),
    );
    setCustomGroups((prev) => {
      const withoutOld = prev.filter((g) => g !== oldKey);
      return prev.includes(oldKey) && !withoutOld.includes(nextName)
        ? [...withoutOld, nextName]
        : withoutOld;
    });
    setExcludedGroups((prev) =>
      prev.map((k) => (k === oldKey ? nextName : k)).filter((v, i, a) => a.indexOf(v) === i),
    );
    if (activeGroupKey === oldKey) setActiveGroupKey(nextName);
    setSelectedGroupKeys((prev) =>
      prev.map((k) => (k === oldKey ? nextName : k)).filter((v, i, a) => a.indexOf(v) === i),
    );
    setRenamingKey(null);
    onNotify(
      "ok",
      mergedIntoExisting
        ? `Merged "${groupLabelOf(oldKey)}" into "${nextName}".`
        : `Renamed group to "${nextName}".`,
    );
  }

  function mergeGroupsByKeys(sourceKeys: string[], rawTargetName: string, dedupeUrls: boolean) {
    const targetName = rawTargetName.trim();
    if (!targetName) {
      onNotify("error", "Enter a target group name for the merge.");
      return;
    }
    if (sourceKeys.length < 2) {
      onNotify("error", "Select at least two groups to merge.");
      return;
    }

    pushUndo();
    const sourceSet = new Set(sourceKeys);
    const seenUrls = new Set<string>();
    const nextChannels: Channel[] = [];

    for (const c of channels) {
      const key = groupKeyOf(c.group);
      const inMerge = sourceSet.has(key) || key === targetName;
      if (!inMerge) {
        nextChannels.push(c);
        continue;
      }
      if (dedupeUrls) {
        const u = c.url.trim();
        if (seenUrls.has(u)) continue;
        seenUrls.add(u);
      }
      nextChannels.push(toChannelWithGroup(c, targetName));
    }

    onChangeChannels(nextChannels);

    const currentOrder = groups.map((g) => g.key);
    const firstIdx = currentOrder.findIndex((k) => sourceSet.has(k) || k === targetName);
    const remaining = currentOrder.filter((k) => !sourceSet.has(k) && k !== targetName);
    const insertAt = firstIdx === -1 ? remaining.length : Math.min(firstIdx, remaining.length);
    remaining.splice(insertAt, 0, targetName);
    setGroupOrder(remaining);

    setCustomGroups((prev) => {
      const cleaned = prev.filter((k) => !sourceSet.has(k));
      const hasAnyChannels = nextChannels.some((c) => groupKeyOf(c.group) === targetName);
      if (!hasAnyChannels && !cleaned.includes(targetName)) return [...cleaned, targetName];
      return cleaned;
    });
    setExcludedGroups((prev) => prev.filter((k) => !sourceSet.has(k)));
    setSelectedGroupKeys([]);
    setQuickMergeKey(null);
    setQuickMergeTarget("");
    setActiveGroupKey(targetName);

    const removedDupes = channels.length - nextChannels.length;
    onNotify(
      "ok",
      `Merged ${sourceKeys.length} groups into "${targetName}"${
        removedDupes > 0 ? ` (${removedDupes} duplicate URLs removed)` : ""
      }.`,
    );
  }

  function handleMergeExactDuplicates() {
    if (duplicateGroupClusters.length === 0) return;
    pushUndo();

    const remap = new Map<string, string>();
    const dropped = new Set<string>();
    for (const cluster of duplicateGroupClusters) {
      const canonical = cluster[0];
      if (!canonical) continue;
      for (let i = 1; i < cluster.length; i++) {
        const dup = cluster[i];
        if (!dup) continue;
        remap.set(dup, canonical);
        dropped.add(dup);
      }
    }

    const nextChannels = channels.map((c) => {
      const key = groupKeyOf(c.group);
      const target = remap.get(key);
      return target ? toChannelWithGroup(c, target) : c;
    });

    onChangeChannels(nextChannels);
    setGroupOrder(groups.map((g) => g.key).filter((k) => !dropped.has(k)));
    setCustomGroups((prev) => prev.filter((k) => !dropped.has(k)));
    setExcludedGroups((prev) => prev.filter((k) => !dropped.has(k)));
    setSelectedGroupKeys([]);
    onNotify(
      "ok",
      `Merged ${duplicateGroupClusters.length} duplicate group set${
        duplicateGroupClusters.length === 1 ? "" : "s"
      }.`,
    );
  }

  function handleDeleteGroups(keysToDelete: string[], removeChannels: boolean) {
    if (keysToDelete.length === 0) return;
    pushUndo();
    const deleteSet = new Set(keysToDelete);

    if (removeChannels) {
      onChangeChannels(channels.filter((c) => !deleteSet.has(groupKeyOf(c.group))));
    } else {
      onChangeChannels(
        channels.map((c) =>
          deleteSet.has(groupKeyOf(c.group)) ? toChannelWithGroup(c, UNGROUPED_KEY) : c,
        ),
      );
    }

    setCustomGroups((prev) => prev.filter((k) => !deleteSet.has(k)));
    setGroupOrder(groups.map((g) => g.key).filter((k) => !deleteSet.has(k)));
    setExcludedGroups((prev) => prev.filter((k) => !deleteSet.has(k)));
    setSelectedGroupKeys((prev) => prev.filter((k) => !deleteSet.has(k)));

    if (deleteSet.has(activeGroupKey)) {
      setActiveGroupKey(ALL_GROUPS_KEY);
    }
    onNotify(
      "ok",
      removeChannels
        ? `Deleted ${keysToDelete.length} group${keysToDelete.length === 1 ? "" : "s"} and their channels.`
        : `Removed ${keysToDelete.length} group label${keysToDelete.length === 1 ? "" : "s"} (channels moved to Ungrouped).`,
    );
  }

  function toggleGroupExcluded(key: string) {
    pushUndo();
    setExcludedGroups((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  }

  function setGroupsExcluded(keys: string[], excluded: boolean) {
    if (keys.length === 0) return;
    pushUndo();
    const set = new Set(keys);
    setExcludedGroups((prev) => {
      if (excluded) {
        return [...new Set([...prev, ...keys])];
      }
      return prev.filter((k) => !set.has(k));
    });
  }

  function moveGroup(key: string, direction: -1 | 1) {
    const order = groups.map((g) => g.key);
    const idx = order.indexOf(key);
    const targetIdx = idx + direction;
    if (idx === -1 || targetIdx < 0 || targetIdx >= order.length) return;
    pushUndo();
    const next = [...order];
    const [moved] = next.splice(idx, 1);
    if (moved) next.splice(targetIdx, 0, moved);
    setGroupOrder(next);
    onChangeChannels(reorderChannelsByGroupOrder(channels, next));
  }

  function sortGroups(by: "alpha" | "count") {
    pushUndo();
    const sorted = [...groups].sort((a, b) => {
      if (by === "alpha") return a.label.localeCompare(b.label);
      return b.total - a.total || a.label.localeCompare(b.label);
    });
    const nextOrder = sorted.map((g) => g.key);
    setGroupOrder(nextOrder);
    onChangeChannels(reorderChannelsByGroupOrder(channels, nextOrder));
    onNotify("ok", by === "alpha" ? "Sorted groups A–Z." : "Sorted groups by channel count.");
  }

  // ── Channel Operations ─────────────────────────────────────────────────

  function openAddChannelForm() {
    const defaultGroup =
      activeGroupKey === ALL_GROUPS_KEY || activeGroupKey === UNGROUPED_KEY ? "" : activeGroupKey;
    setAddDraft({
      name: "",
      url: "",
      group: defaultGroup,
      tvgId: "",
      logo: "",
      duration: "-1",
    });
    setPastingM3u(false);
    setAddingChannel(true);
  }

  function handleAddChannel() {
    const name = addDraft.name.trim();
    const url = addDraft.url.trim();
    if (!name) {
      onNotify("error", "Enter a channel name.");
      return;
    }
    if (!STREAM_URL_RE.test(url)) {
      onNotify("error", "Enter a valid stream URL (e.g. http:// or https://).");
      return;
    }
    pushUndo();
    const group = addDraft.group.trim();
    const tvgId = addDraft.tvgId.trim();
    const logo = addDraft.logo.trim();
    const duration = addDraft.duration.trim() || "-1";

    const nextChannel: Channel = {
      id: makeChannelId(),
      name,
      url,
      ...(group ? { group } : {}),
      ...(tvgId ? { tvgId } : {}),
      ...(logo ? { logo } : {}),
      duration,
    };

    onChangeChannels([...channels, nextChannel]);
    if (group && !groups.some((g) => g.key === group)) {
      setGroupOrder([...groups.map((g) => g.key), group]);
    }
    setAddingChannel(false);
    onNotify("ok", `Added "${name}" to ${group || UNGROUPED_LABEL}.`);
  }

  function handlePasteIntoGroup() {
    const raw = pasteText.trim();
    if (!raw) {
      onNotify("error", "Paste #EXTINF entries or stream URLs first.");
      return;
    }

    const targetGroup =
      activeGroupKey === ALL_GROUPS_KEY || activeGroupKey === UNGROUPED_KEY
        ? undefined
        : activeGroupKey;

    const withHeader = raw.toUpperCase().includes("#EXTM3U") ? raw : `#EXTM3U\n${raw}`;
    const parsed = parseM3U(withHeader);
    let imported: Channel[] = parsed.channels;

    if (imported.length === 0) {
      // Fallback: plain URLs one per line
      const lines = raw
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => STREAM_URL_RE.test(l));
      imported = lines.map((url, idx) => ({
        id: makeChannelId(),
        name: `Channel ${idx + 1}`,
        url,
        ...(targetGroup ? { group: targetGroup } : {}),
      }));
    } else {
      imported = imported.map((c) => ({
        ...c,
        id: makeChannelId(),
        ...(targetGroup ? { group: targetGroup } : c.group ? { group: c.group } : {}),
      }));
    }

    if (imported.length === 0) {
      onNotify("error", "No valid stream URLs found in the pasted text.");
      return;
    }

    pushUndo();
    onChangeChannels([...channels, ...imported]);
    setPasteText("");
    setPastingM3u(false);
    onNotify(
      "ok",
      `Added ${imported.length} channel${imported.length === 1 ? "" : "s"} into ${
        targetGroup ?? "playlist"
      }.`,
    );
  }

  function startEditChannel(c: Channel) {
    setEditingChannelId(c.id);
    setEditDraft({
      name: c.name,
      url: c.url,
      group: c.group ?? "",
      tvgId: c.tvgId ?? "",
      logo: c.logo ?? "",
      duration: c.duration ?? "-1",
    });
  }

  function saveEditChannel(id: string) {
    const name = editDraft.name.trim();
    const url = editDraft.url.trim();
    if (!name) {
      onNotify("error", "Channel name cannot be empty.");
      return;
    }
    if (!STREAM_URL_RE.test(url)) {
      onNotify("error", "Enter a valid stream URL.");
      return;
    }

    pushUndo();
    const group = editDraft.group.trim();
    const tvgId = editDraft.tvgId.trim();
    const logo = editDraft.logo.trim();
    const duration = editDraft.duration.trim() || "-1";

    onChangeChannels(
      channels.map((c) => {
        if (c.id !== id) return c;
        const { group: _g, tvgId: _t, logo: _l, ...base } = c;
        return {
          ...base,
          name,
          url,
          duration,
          ...(group ? { group } : {}),
          ...(tvgId ? { tvgId } : {}),
          ...(logo ? { logo } : {}),
        };
      }),
    );

    if (group && !groups.some((g) => g.key === group)) {
      setGroupOrder([...groups.map((g) => g.key), group]);
    }
    setEditingChannelId(null);
    onNotify("ok", `Updated "${name}".`);
  }

  function handleRemoveChannels(ids: string[]) {
    if (ids.length === 0) return;
    pushUndo();
    const set = new Set(ids);
    onChangeChannels(channels.filter((c) => !set.has(c.id)));
    setSelectedChannelIds((prev) => prev.filter((id) => !set.has(id)));
    if (editingChannelId && set.has(editingChannelId)) setEditingChannelId(null);
    onNotify("ok", `Removed ${ids.length} channel${ids.length === 1 ? "" : "s"}.`);
  }

  function handleMoveChannelsToGroup(ids: string[], rawTarget: string) {
    const target = rawTarget.trim();
    if (ids.length === 0) return;
    const nextKey = target === "" || target === UNGROUPED_LABEL ? UNGROUPED_KEY : target;
    pushUndo();
    const set = new Set(ids);
    onChangeChannels(channels.map((c) => (set.has(c.id) ? toChannelWithGroup(c, nextKey) : c)));
    if (nextKey !== UNGROUPED_KEY && !groups.some((g) => g.key === nextKey)) {
      setGroupOrder([...groups.map((g) => g.key), nextKey]);
    }
    setSelectedChannelIds([]);
    setMoveTargetGroup("");
    onNotify(
      "ok",
      `Moved ${ids.length} channel${ids.length === 1 ? "" : "s"} to "${groupLabelOf(nextKey)}".`,
    );
  }

  function moveChannelInActiveGroup(channelId: string, direction: -1 | 1) {
    const scopeIds = activeChannels.map((c) => c.id);
    const localIdx = scopeIds.indexOf(channelId);
    const swapLocalIdx = localIdx + direction;
    if (localIdx === -1 || swapLocalIdx < 0 || swapLocalIdx >= scopeIds.length) return;
    const swapId = scopeIds[swapLocalIdx];
    if (!swapId) return;

    const globalA = channels.findIndex((c) => c.id === channelId);
    const globalB = channels.findIndex((c) => c.id === swapId);
    if (globalA === -1 || globalB === -1) return;

    pushUndo();
    const next = [...channels];
    const itemA = next[globalA];
    const itemB = next[globalB];
    if (!itemA || !itemB) return;
    next[globalA] = itemB;
    next[globalB] = itemA;
    onChangeChannels(next);
  }

  function sortActiveGroupChannels() {
    if (activeChannels.length < 2) return;
    pushUndo();
    const scopeIds = new Set(activeChannels.map((c) => c.id));
    const sorted = [...activeChannels].sort((a, b) => a.name.localeCompare(b.name));
    let cursor = 0;
    const next = channels.map((c) => {
      if (!scopeIds.has(c.id)) return c;
      const replacement = sorted[cursor++];
      return replacement ?? c;
    });
    onChangeChannels(next);
    onNotify("ok", "Sorted channels A–Z.");
  }

  function dedupeActiveGroupChannels() {
    const scopeIds = new Set(activeChannels.map((c) => c.id));
    const seen = new Set<string>();
    const toDrop = new Set<string>();
    for (const c of activeChannels) {
      const key = c.url.trim();
      if (seen.has(key)) toDrop.add(c.id);
      else seen.add(key);
    }
    if (toDrop.size === 0) {
      onNotify("ok", "No duplicate stream URLs found in this view.");
      return;
    }
    pushUndo();
    onChangeChannels(channels.filter((c) => !(scopeIds.has(c.id) && toDrop.has(c.id))));
    onNotify("ok", `Removed ${toDrop.size} duplicate channel${toDrop.size === 1 ? "" : "s"}.`);
  }

  // ── Final M3U Export Handlers ──────────────────────────────────────────

  function handleDownloadFinalM3u() {
    if (finalExport.channels.length === 0) {
      onNotify("error", "No channels match your export settings.");
      return;
    }
    const baseName = playlistName.trim() || "managed-playlist";
    downloadFile(safeFileName(baseName, "m3u"), finalExport.m3uText);
    onNotify(
      "ok",
      `Generated ${safeFileName(baseName, "m3u")} (${finalExport.channels.length} channels across ${finalExport.groupCount} groups).`,
    );
  }

  async function handleCopyFinalM3u() {
    if (finalExport.channels.length === 0) {
      onNotify("error", "No channels match your export settings.");
      return;
    }
    try {
      await copyToClipboard(finalExport.m3uText);
      onNotify("ok", `Copied ${finalExport.channels.length} channels as M3U.`);
    } catch {
      onNotify("error", "Clipboard permission denied.");
    }
  }

  async function handleSaveFinalToLibrary() {
    if (finalExport.channels.length === 0) {
      onNotify("error", "No channels to save.");
      return;
    }
    const name = playlistName.trim() || "Managed playlist";
    if (!playlistName.trim()) {
      onChangePlaylistName(name);
    }
    setSavingLibrary(true);
    try {
      await onSavePlaylist(name, finalExport.channels);
    } finally {
      setSavingLibrary(false);
    }
  }

  // ── Empty State ────────────────────────────────────────────────────────

  if (channels.length === 0 && customGroups.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 rounded-lg border border-dashed border-border bg-background/40 px-6 py-12 text-center">
        <span className="flex size-11 items-center justify-center rounded-lg border border-border bg-surface text-primary">
          <Layers className="size-5" />
        </span>
        <div className="max-w-md space-y-1.5">
          <p className="text-sm font-medium text-foreground">No playlist loaded yet</p>
          <p className="text-xs text-muted-foreground">
            Load channels from M3U Link, Xtream Codes, Stalker Portal, or Saved Playlists to edit
            groups, merge categories, and generate a clean final M3U file — or start a custom
            playlist from scratch.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="primary" size="sm" onClick={onGoToImport}>
            Import playlist
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setCustomGroups(["General"]);
              setGroupOrder(["General"]);
              setActiveGroupKey("General");
              openAddChannelForm();
            }}
          >
            <FolderPlus className="size-3.5" />
            Start new playlist
          </Button>
        </div>
      </div>
    );
  }

  const allVisibleGroupsSelected =
    visibleGroups.length > 0 && visibleGroups.every((g) => selectedGroupKeys.includes(g.key));
  const allPagedChannelsSelected =
    pagedChannels.length > 0 && pagedChannels.every((c) => selectedChannelIds.includes(c.id));

  return (
    <div className="space-y-4">
      {/* Top status & quick global toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <span className="font-medium text-foreground">{groups.length} groups</span>
          <span aria-hidden="true">·</span>
          <span>{channels.length.toLocaleString()} channels loaded</span>
          {excludedGroups.length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-warning">{excludedGroups.length} excluded from export</span>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {duplicateGroupClusters.length > 0 && (
            <Button
              size="sm"
              variant="accent"
              className="whitespace-nowrap"
              onClick={handleMergeExactDuplicates}
            >
              <Sparkles className="size-3.5" />
              Merge {duplicateGroupClusters.length} exact dup
              {duplicateGroupClusters.length === 1 ? "" : "s"}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="whitespace-nowrap"
            disabled={undoStack.length === 0}
            onClick={handleUndo}
          >
            <Undo2 className="size-3.5" />
            Undo{undoStack.length > 0 ? ` (${undoStack.length})` : ""}
          </Button>
        </div>
      </div>

      {/* Main 2-column editor workspace: Groups (left) + Channels/Group Data (right) */}
      <div className="grid gap-4 md:grid-cols-[270px_minmax(0,1fr)]">
        {/* LEFT PANE: GROUPS */}
        <div className="flex min-w-0 flex-col rounded-lg border border-border bg-background/40">
          <div className="space-y-2 border-b border-border p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Groups</span>
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11px]"
                  title="Sort groups alphabetically"
                  onClick={() => sortGroups("alpha")}
                >
                  <ArrowDownAZ className="size-3.5" />
                  A–Z
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11px]"
                  title="Sort groups by channel count"
                  onClick={() => sortGroups("count")}
                >
                  Count
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-7 px-2 text-[11px] whitespace-nowrap"
                  onClick={() => {
                    setCreatingGroup((v) => !v);
                    setNewGroupName("");
                  }}
                >
                  <FolderPlus className="size-3.5" />
                  New
                </Button>
              </div>
            </div>

            {creatingGroup && (
              <div className="flex items-center gap-1.5 pt-1">
                <Input
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  placeholder="New group name"
                  className="h-8 text-xs"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleCreateGroup();
                    if (e.key === "Escape") setCreatingGroup(false);
                  }}
                />
                <Button
                  size="sm"
                  variant="primary"
                  className="h-8 px-2.5"
                  onClick={handleCreateGroup}
                >
                  Add
                </Button>
              </div>
            )}

            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={groupSearch}
                onChange={(e) => setGroupSearch(e.target.value)}
                placeholder="Filter groups…"
                className="h-8 pl-8 text-xs"
              />
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <label className="flex cursor-pointer items-center gap-1.5 select-none">
                <input
                  type="checkbox"
                  checked={allVisibleGroupsSelected}
                  onChange={(e) => {
                    if (e.target.checked) {
                      setSelectedGroupKeys([
                        ...new Set([...selectedGroupKeys, ...visibleGroups.map((g) => g.key)]),
                      ]);
                    } else {
                      const visSet = new Set(visibleGroups.map((g) => g.key));
                      setSelectedGroupKeys((prev) => prev.filter((k) => !visSet.has(k)));
                    }
                  }}
                  className="size-3.5 accent-primary"
                />
                Select visible ({visibleGroups.length})
              </label>
              {selectedGroupKeys.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedGroupKeys([])}
                  className="text-foreground underline-offset-2 hover:underline"
                >
                  Clear ({selectedGroupKeys.length})
                </button>
              )}
            </div>
          </div>

          {/* Bulk Group Actions / Merge Bar */}
          {selectedGroupKeys.length > 0 && (
            <div className="space-y-2 border-b border-border bg-surface/80 p-3">
              <div className="flex items-center justify-between text-[11px] font-medium text-foreground">
                <span className="tabular-nums">
                  {selectedGroupKeys.length} group{selectedGroupKeys.length === 1 ? "" : "s"}{" "}
                  selected
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setGroupsExcluded(selectedGroupKeys, false)}
                    className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
                    title="Include selected groups in export"
                  >
                    Include
                  </button>
                  <button
                    type="button"
                    onClick={() => setGroupsExcluded(selectedGroupKeys, true)}
                    className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
                    title="Exclude selected groups from export"
                  >
                    Exclude
                  </button>
                </div>
              </div>

              {selectedGroupKeys.length >= 2 && (
                <div className="space-y-1.5">
                  <label className="block text-[11px] text-muted-foreground">
                    Merge into group name
                  </label>
                  <Input
                    value={mergeTargetName}
                    onChange={(e) => setMergeTargetName(e.target.value)}
                    placeholder="Target group name"
                    className="h-8 text-xs"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        mergeGroupsByKeys(selectedGroupKeys, mergeTargetName, mergeDedupe);
                      }
                    }}
                  />
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground select-none">
                    <input
                      type="checkbox"
                      checked={mergeDedupe}
                      onChange={(e) => setMergeDedupe(e.target.checked)}
                      className="size-3.5 accent-primary"
                    />
                    Deduplicate identical URLs
                  </label>
                  <Button
                    size="sm"
                    variant="primary"
                    className="w-full whitespace-nowrap"
                    onClick={() =>
                      mergeGroupsByKeys(selectedGroupKeys, mergeTargetName, mergeDedupe)
                    }
                  >
                    <GitMerge className="size-3.5" />
                    Merge {selectedGroupKeys.length} groups
                  </Button>
                </div>
              )}

              <div className="flex gap-1.5 pt-0.5">
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 flex-1 px-2 text-[11px]"
                  onClick={() => handleDeleteGroups(selectedGroupKeys, false)}
                  title="Remove group labels and keep channels as Ungrouped"
                >
                  Ungroup
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  className="h-7 flex-1 px-2 text-[11px]"
                  onClick={() => handleDeleteGroups(selectedGroupKeys, true)}
                  title="Delete selected groups and all channels inside them"
                >
                  <Trash2 className="size-3" />
                  Delete
                </Button>
              </div>
            </div>
          )}

          {/* Group List */}
          <div className="max-h-[460px] flex-1 overflow-y-auto divide-y divide-border">
            <button
              type="button"
              onClick={() => setActiveGroupKey(ALL_GROUPS_KEY)}
              className={cn(
                "flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors",
                activeGroupKey === ALL_GROUPS_KEY
                  ? "bg-primary/15 font-medium text-foreground"
                  : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
              )}
            >
              <span className="truncate">All channels</span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums">
                {channels.length.toLocaleString()}
              </span>
            </button>

            {visibleGroups.length === 0 ? (
              <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                No groups match &ldquo;{groupSearch}&rdquo;.
              </p>
            ) : (
              visibleGroups.map((g, idx) => {
                const isSelected = selectedGroupKeys.includes(g.key);
                const isActive = activeGroupKey === g.key;
                const isRenaming = renamingKey === g.key;
                const isQuickMerging = quickMergeKey === g.key;
                const globalIdx = groups.findIndex((x) => x.key === g.key);

                return (
                  <div
                    key={g.key}
                    className={cn(
                      "group/row px-2.5 py-2 transition-colors",
                      isActive ? "bg-primary/10" : "hover:bg-secondary/40",
                      g.excluded && "opacity-60",
                    )}
                  >
                    {isRenaming ? (
                      <div className="flex items-center gap-1">
                        <Input
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          className="h-7 text-xs"
                          autoFocus
                          onKeyDown={(e) => {
                            if (e.key === "Enter") handleRenameGroup(g.key, renameValue);
                            if (e.key === "Escape") setRenamingKey(null);
                          }}
                        />
                        <button
                          type="button"
                          aria-label="Save group name"
                          onClick={() => handleRenameGroup(g.key, renameValue)}
                          className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground"
                        >
                          <Check className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label="Cancel rename"
                          onClick={() => setRenamingKey(null)}
                          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          aria-label={`Select group ${g.label}`}
                          checked={isSelected}
                          onChange={(e) => {
                            setSelectedGroupKeys((prev) =>
                              e.target.checked ? [...prev, g.key] : prev.filter((k) => k !== g.key),
                            );
                          }}
                          className="size-3.5 shrink-0 accent-primary"
                        />

                        <button
                          type="button"
                          onClick={() => setActiveGroupKey(g.key)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <p
                            className={cn(
                              "truncate text-xs",
                              isActive ? "font-medium text-foreground" : "text-foreground/90",
                              g.excluded && "line-through",
                            )}
                          >
                            {g.label}
                          </p>
                          <p className="font-mono text-[10px] text-muted-foreground tabular-nums">
                            {g.total} ch
                            {hasCheckedChannels ? ` · ${g.working} ok` : ""}
                            {g.excluded ? " · hidden" : ""}
                          </p>
                        </button>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            title={g.excluded ? "Include in export" : "Exclude from export"}
                            aria-label={g.excluded ? `Include ${g.label}` : `Exclude ${g.label}`}
                            onClick={() => toggleGroupExcluded(g.key)}
                            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                          >
                            {g.excluded ? (
                              <EyeOff className="size-3" />
                            ) : (
                              <Eye className="size-3" />
                            )}
                          </button>
                          <button
                            type="button"
                            title="Rename group"
                            aria-label={`Rename ${g.label}`}
                            onClick={() => {
                              setRenamingKey(g.key);
                              setRenameValue(g.isUngrouped ? "" : g.label);
                              setQuickMergeKey(null);
                            }}
                            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                          >
                            <Pencil className="size-3" />
                          </button>
                          <button
                            type="button"
                            title="Merge into another group"
                            aria-label={`Merge ${g.label}`}
                            disabled={groups.length < 2}
                            onClick={() => {
                              if (isQuickMerging) {
                                setQuickMergeKey(null);
                              } else {
                                const fallback =
                                  groups.find((x) => x.key !== g.key && !x.isUngrouped)?.key ?? "";
                                setQuickMergeKey(g.key);
                                setQuickMergeTarget(fallback);
                                setRenamingKey(null);
                              }
                            }}
                            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40"
                          >
                            <GitMerge className="size-3" />
                          </button>
                          <button
                            type="button"
                            title="Move group up"
                            aria-label={`Move ${g.label} up`}
                            disabled={globalIdx <= 0}
                            onClick={() => moveGroup(g.key, -1)}
                            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-30"
                          >
                            <ArrowUp className="size-3" />
                          </button>
                          <button
                            type="button"
                            title="Move group down"
                            aria-label={`Move ${g.label} down`}
                            disabled={globalIdx === -1 || globalIdx >= groups.length - 1 || idx < 0}
                            onClick={() => moveGroup(g.key, 1)}
                            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-30"
                          >
                            <ArrowDown className="size-3" />
                          </button>
                          <button
                            type="button"
                            title="Delete group and its channels"
                            aria-label={`Delete ${g.label}`}
                            onClick={() => handleDeleteGroups([g.key], true)}
                            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                          >
                            <Trash2 className="size-3" />
                          </button>
                        </div>
                      </div>
                    )}

                    {isQuickMerging && (
                      <div className="mt-2 flex items-center gap-1.5 border-t border-border/60 pt-2">
                        <select
                          value={quickMergeTarget}
                          onChange={(e) => setQuickMergeTarget(e.target.value)}
                          className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground focus:border-ring focus:outline-none"
                        >
                          <option value="">Merge into…</option>
                          {groups
                            .filter((x) => x.key !== g.key && !x.isUngrouped)
                            .map((x) => (
                              <option key={x.key} value={x.key}>
                                {x.label} ({x.total})
                              </option>
                            ))}
                        </select>
                        <Button
                          size="sm"
                          variant="primary"
                          className="h-7 px-2 text-[11px]"
                          disabled={!quickMergeTarget}
                          onClick={() =>
                            mergeGroupsByKeys(
                              [g.key, quickMergeTarget],
                              quickMergeTarget,
                              mergeDedupe,
                            )
                          }
                        >
                          Merge
                        </Button>
                        <button
                          type="button"
                          aria-label="Cancel quick merge"
                          onClick={() => setQuickMergeKey(null)}
                          className="flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-secondary"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* RIGHT PANE: SELECTED GROUP DATA & CHANNELS */}
        <div className="flex min-w-0 flex-col rounded-lg border border-border bg-background/40">
          {/* Group Data Header */}
          <div className="space-y-3 border-b border-border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-medium text-foreground">
                  {activeGroupEntry ? activeGroupEntry.label : "All channels"}
                </h3>
                <p className="text-[11px] text-muted-foreground tabular-nums">
                  {activeChannels.length.toLocaleString()} shown
                  {activeGroupEntry
                    ? ` · ${activeGroupEntry.total} in group${
                        activeGroupEntry.excluded ? " · excluded from export" : ""
                      }`
                    : ` · across ${groups.length} groups`}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="primary"
                  className="h-8 whitespace-nowrap"
                  onClick={openAddChannelForm}
                >
                  <Plus className="size-3.5" />
                  Add channel
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-8 whitespace-nowrap"
                  onClick={() => {
                    setAddingChannel(false);
                    setPastingM3u((v) => !v);
                  }}
                >
                  <ClipboardPaste className="size-3.5" />
                  Paste M3U
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2 text-xs whitespace-nowrap"
                  disabled={activeChannels.length < 2}
                  onClick={sortActiveGroupChannels}
                >
                  <ArrowDownAZ className="size-3.5" />
                  Sort
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2 text-xs whitespace-nowrap"
                  disabled={activeChannels.length < 2}
                  onClick={dedupeActiveGroupChannels}
                >
                  Dedupe
                </Button>
              </div>
            </div>

            {/* Search & filters inside active group */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[180px] flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={channelSearch}
                  onChange={(e) => setChannelSearch(e.target.value)}
                  placeholder="Search channel name, URL, or TVG ID…"
                  className="h-8 pl-8 text-xs"
                />
              </div>
              {hasCheckedChannels && (
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground select-none whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={workingOnlyView}
                    onChange={(e) => setWorkingOnlyView(e.target.checked)}
                    className="size-3.5 accent-primary"
                  />
                  Working only
                </label>
              )}
            </div>

            {/* Inline Add Channel Form */}
            {addingChannel && (
              <div className="space-y-2.5 rounded-md border border-border bg-surface p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">Add channel to group</span>
                  <button
                    type="button"
                    aria-label="Close add channel form"
                    onClick={() => setAddingChannel(false)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Input
                    value={addDraft.name}
                    onChange={(e) => setAddDraft((d) => ({ ...d, name: e.target.value }))}
                    placeholder="Channel name *"
                    className="h-8 text-xs"
                  />
                  <Input
                    value={addDraft.group}
                    list="playlist-manager-groups"
                    onChange={(e) => setAddDraft((d) => ({ ...d, group: e.target.value }))}
                    placeholder="Group title (leave empty for Ungrouped)"
                    className="h-8 text-xs"
                  />
                </div>
                <Input
                  value={addDraft.url}
                  onChange={(e) => setAddDraft((d) => ({ ...d, url: e.target.value }))}
                  placeholder="Stream URL * (http://... or https://...)"
                  className="h-8 font-mono text-xs"
                />
                <div className="grid gap-2 sm:grid-cols-3">
                  <Input
                    value={addDraft.tvgId}
                    onChange={(e) => setAddDraft((d) => ({ ...d, tvgId: e.target.value }))}
                    placeholder="tvg-id (optional)"
                    className="h-8 text-xs"
                  />
                  <Input
                    value={addDraft.logo}
                    onChange={(e) => setAddDraft((d) => ({ ...d, logo: e.target.value }))}
                    placeholder="tvg-logo URL (optional)"
                    className="h-8 text-xs"
                  />
                  <Input
                    value={addDraft.duration}
                    onChange={(e) => setAddDraft((d) => ({ ...d, duration: e.target.value }))}
                    placeholder="Duration (-1)"
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setAddingChannel(false)}>
                    Cancel
                  </Button>
                  <Button size="sm" variant="primary" onClick={handleAddChannel}>
                    Add channel
                  </Button>
                </div>
              </div>
            )}

            {/* Inline Paste M3U Snippet Form */}
            {pastingM3u && (
              <div className="space-y-2 rounded-md border border-border bg-surface p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">
                    Paste M3U entries or stream URLs into{" "}
                    {activeGroupEntry ? `"${activeGroupEntry.label}"` : "playlist"}
                  </span>
                  <button
                    type="button"
                    aria-label="Close paste M3U form"
                    onClick={() => setPastingM3u(false)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
                <Textarea
                  rows={4}
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder={
                    '#EXTINF:-1 tvg-id="bbc1.uk" tvg-logo="https://...",BBC One HD\nhttp://stream.example.com/live/bbc1.m3u8'
                  }
                />
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setPastingM3u(false)}>
                    Cancel
                  </Button>
                  <Button size="sm" variant="primary" onClick={handlePasteIntoGroup}>
                    Import entries
                  </Button>
                </div>
              </div>
            )}

            {/* Bulk Channel Selection Bar */}
            {selectedChannelIds.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface px-3 py-2">
                <span className="text-xs font-medium text-foreground tabular-nums">
                  {selectedChannelIds.length} selected
                </span>
                <div className="flex min-w-[200px] flex-1 items-center gap-1.5">
                  <FolderInput className="size-3.5 shrink-0 text-muted-foreground" />
                  <Input
                    value={moveTargetGroup}
                    list="playlist-manager-groups"
                    onChange={(e) => setMoveTargetGroup(e.target.value)}
                    placeholder="Move to group (pick or type new)…"
                    className="h-7 text-xs"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    className="h-7 px-2.5 text-xs whitespace-nowrap"
                    disabled={!moveTargetGroup.trim()}
                    onClick={() => handleMoveChannelsToGroup(selectedChannelIds, moveTargetGroup)}
                  >
                    Move
                  </Button>
                </div>
                <Button
                  size="sm"
                  variant="danger"
                  className="h-7 px-2.5 text-xs whitespace-nowrap"
                  onClick={() => handleRemoveChannels(selectedChannelIds)}
                >
                  <Trash2 className="size-3" />
                  Remove
                </Button>
              </div>
            )}
          </div>

          <datalist id="playlist-manager-groups">
            {groups
              .filter((g) => !g.isUngrouped)
              .map((g) => (
                <option key={g.key} value={g.label} />
              ))}
          </datalist>

          {/* Channel Rows Table */}
          {pagedChannels.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-12 text-center">
              <p className="text-xs font-medium text-foreground">
                {activeGroupEntry && activeGroupEntry.total === 0
                  ? `No channels in "${activeGroupEntry.label}" yet`
                  : "No channels match this filter"}
              </p>
              <p className="text-[11px] text-muted-foreground">
                Add a channel manually, paste M3U entries, or move channels here from another group.
              </p>
            </div>
          ) : (
            <div className="max-h-[420px] flex-1 overflow-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-border bg-surface text-[11px] text-muted-foreground">
                  <tr>
                    <th className="w-8 px-3 py-2">
                      <input
                        type="checkbox"
                        aria-label="Select channels on this page"
                        checked={allPagedChannelsSelected}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedChannelIds([
                              ...new Set([
                                ...selectedChannelIds,
                                ...pagedChannels.map((c) => c.id),
                              ]),
                            ]);
                          } else {
                            const pageSet = new Set(pagedChannels.map((c) => c.id));
                            setSelectedChannelIds((prev) => prev.filter((id) => !pageSet.has(id)));
                          }
                        }}
                        className="size-3.5 accent-primary"
                      />
                    </th>
                    <th className="px-2 py-2 font-medium">Channel</th>
                    {activeGroupKey === ALL_GROUPS_KEY && (
                      <th className="px-2 py-2 font-medium">Group</th>
                    )}
                    <th className="px-3 py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {pagedChannels.map((c) => {
                    const isChecked = selectedChannelIds.includes(c.id);
                    const isEditing = editingChannelId === c.id;
                    const check = checks[c.url];

                    if (isEditing) {
                      return (
                        <tr key={c.id} className="bg-surface/90">
                          <td colSpan={activeGroupKey === ALL_GROUPS_KEY ? 4 : 3} className="p-3">
                            <div className="space-y-2">
                              <div className="grid gap-2 sm:grid-cols-2">
                                <Input
                                  value={editDraft.name}
                                  onChange={(e) =>
                                    setEditDraft((d) => ({ ...d, name: e.target.value }))
                                  }
                                  placeholder="Channel name *"
                                  className="h-8 text-xs"
                                />
                                <Input
                                  value={editDraft.group}
                                  list="playlist-manager-groups"
                                  onChange={(e) =>
                                    setEditDraft((d) => ({ ...d, group: e.target.value }))
                                  }
                                  placeholder="Group title"
                                  className="h-8 text-xs"
                                />
                              </div>
                              <Input
                                value={editDraft.url}
                                onChange={(e) =>
                                  setEditDraft((d) => ({ ...d, url: e.target.value }))
                                }
                                placeholder="Stream URL *"
                                className="h-8 font-mono text-xs"
                              />
                              <div className="grid gap-2 sm:grid-cols-3">
                                <Input
                                  value={editDraft.tvgId}
                                  onChange={(e) =>
                                    setEditDraft((d) => ({ ...d, tvgId: e.target.value }))
                                  }
                                  placeholder="tvg-id"
                                  className="h-8 text-xs"
                                />
                                <Input
                                  value={editDraft.logo}
                                  onChange={(e) =>
                                    setEditDraft((d) => ({ ...d, logo: e.target.value }))
                                  }
                                  placeholder="tvg-logo URL"
                                  className="h-8 text-xs"
                                />
                                <Input
                                  value={editDraft.duration}
                                  onChange={(e) =>
                                    setEditDraft((d) => ({ ...d, duration: e.target.value }))
                                  }
                                  placeholder="Duration (-1)"
                                  className="h-8 font-mono text-xs"
                                />
                              </div>
                              <div className="flex justify-end gap-2">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => setEditingChannelId(null)}
                                >
                                  Cancel
                                </Button>
                                <Button
                                  size="sm"
                                  variant="primary"
                                  onClick={() => saveEditChannel(c.id)}
                                >
                                  Save changes
                                </Button>
                              </div>
                            </div>
                          </td>
                        </tr>
                      );
                    }

                    return (
                      <tr
                        key={c.id}
                        className={cn(
                          "transition-colors hover:bg-secondary/40",
                          playingId === c.id && "bg-primary/10",
                        )}
                      >
                        <td className="px-3 py-2 align-middle">
                          <input
                            type="checkbox"
                            aria-label={`Select ${c.name}`}
                            checked={isChecked}
                            onChange={(e) => {
                              setSelectedChannelIds((prev) =>
                                e.target.checked
                                  ? [...prev, c.id]
                                  : prev.filter((id) => id !== c.id),
                              );
                            }}
                            className="size-3.5 accent-primary"
                          />
                        </td>
                        <td className="max-w-[260px] px-2 py-2">
                          <div className="flex items-center gap-2">
                            {c.logo ? (
                              <img
                                src={c.logo}
                                alt=""
                                loading="lazy"
                                referrerPolicy="no-referrer"
                                onError={(e) => {
                                  (e.currentTarget as HTMLImageElement).style.display = "none";
                                }}
                                className="h-7 w-10 shrink-0 rounded border border-border object-cover"
                              />
                            ) : (
                              <span className="flex h-7 w-10 shrink-0 items-center justify-center rounded border border-border bg-secondary text-[11px] font-medium text-muted-foreground">
                                {c.name.charAt(0).toUpperCase()}
                              </span>
                            )}
                            <div className="min-w-0">
                              <p className="truncate font-medium text-foreground">{c.name}</p>
                              <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                                <span className="truncate font-mono">{c.url}</span>
                                {c.tvgId && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="shrink-0 font-mono">{c.tvgId}</span>
                                  </>
                                )}
                                {check && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span
                                      className={cn(
                                        "shrink-0 font-medium",
                                        check.status === "ok"
                                          ? "text-success"
                                          : check.status === "timeout" || check.status === "expired"
                                            ? "text-warning"
                                            : "text-destructive",
                                      )}
                                    >
                                      {check.status === "ok" ? "working" : check.status}
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>
                        {activeGroupKey === ALL_GROUPS_KEY && (
                          <td className="max-w-[120px] truncate px-2 py-2 text-[11px] text-muted-foreground">
                            {c.group || UNGROUPED_LABEL}
                          </td>
                        )}
                        <td className="px-3 py-2 text-right">
                          <div className="flex items-center justify-end gap-0.5">
                            <button
                              type="button"
                              title="Edit channel"
                              aria-label={`Edit ${c.name}`}
                              onClick={() => startEditChannel(c)}
                              className="flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                            >
                              <Pencil className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Move channel up"
                              aria-label={`Move ${c.name} up`}
                              onClick={() => moveChannelInActiveGroup(c.id, -1)}
                              className="flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                            >
                              <ArrowUp className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Move channel down"
                              aria-label={`Move ${c.name} down`}
                              onClick={() => moveChannelInActiveGroup(c.id, 1)}
                              className="flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                            >
                              <ArrowDown className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Play channel"
                              aria-label={`Play ${c.name}`}
                              onClick={() => onPlayChannel(c)}
                              className={cn(
                                "flex size-7 items-center justify-center rounded hover:bg-secondary",
                                playingId === c.id
                                  ? "text-primary"
                                  : "text-muted-foreground hover:text-foreground",
                              )}
                            >
                              <PlayCircle className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Remove channel"
                              aria-label={`Remove ${c.name}`}
                              onClick={() => handleRemoveChannels([c.id])}
                              className="flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination */}
          {totalChannelPages > 1 && (
            <div className="flex items-center justify-between gap-2 border-t border-border bg-surface/50 px-3 py-2">
              <span className="text-[11px] text-muted-foreground tabular-nums">
                Page {safeChannelPage} of {totalChannelPages} ·{" "}
                {activeChannels.length.toLocaleString()} channels
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={safeChannelPage <= 1}
                  onClick={() => setChannelPage(safeChannelPage - 1)}
                >
                  <ChevronLeft className="size-3.5" />
                  Prev
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={safeChannelPage >= totalChannelPages}
                  onClick={() => setChannelPage(safeChannelPage + 1)}
                >
                  Next
                  <ChevronRight className="size-3.5" />
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* BOTTOM BAR: GENERATE FINAL M3U FILE */}
      <div className="space-y-3 border-t border-border pt-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-foreground">Generate final M3U file</h3>
            <p className="text-xs text-muted-foreground">
              Exports channels grouped in your exact order with your edits, renames, and merges
              applied.
            </p>
          </div>
          <div className="flex items-center gap-2 font-mono text-xs text-muted-foreground tabular-nums">
            <span>{finalExport.groupCount} groups</span>
            <span aria-hidden="true">·</span>
            <span>
              {finalExport.channels.length.toLocaleString()}
              {finalExport.channels.length !== channels.length
                ? ` / ${channels.length.toLocaleString()}`
                : ""}{" "}
              channels
            </span>
            <span aria-hidden="true">·</span>
            <span>{formatByteSize(finalExport.byteSize)}</span>
          </div>
        </div>

        {finalExport.channels.length < channels.length && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
            <span className="tabular-nums">
              Exporting {finalExport.channels.length.toLocaleString()} of{" "}
              {channels.length.toLocaleString()} loaded channels (
              {[
                finalExport.skippedHidden > 0
                  ? `${finalExport.skippedHidden.toLocaleString()} in hidden groups`
                  : null,
                finalExport.skippedDupes > 0
                  ? `${finalExport.skippedDupes.toLocaleString()} duplicate URLs`
                  : null,
                finalExport.skippedNonWorking > 0
                  ? `${finalExport.skippedNonWorking.toLocaleString()} not marked working`
                  : null,
              ]
                .filter(Boolean)
                .join(", ")}
              ).
            </span>
            <button
              type="button"
              onClick={() => {
                setExportExcludeHidden(false);
                setExportDedupeUrls(false);
                setExportWorkingOnly(false);
              }}
              className="shrink-0 font-medium text-primary underline-offset-2 hover:underline"
            >
              Export all {channels.length.toLocaleString()}
            </button>
          </div>
        )}

        <div className="grid gap-2.5 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
              Final playlist name
            </label>
            <Input
              value={playlistName}
              onChange={(e) => onChangePlaylistName(e.target.value)}
              placeholder="my-clean-playlist"
              className="h-9 text-xs"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
              EPG guide URL (optional url-tvg header)
            </label>
            <Input
              value={epgUrl}
              onChange={(e) => setEpgUrl(e.target.value)}
              placeholder="https://example.com/epg.xml.gz"
              className="h-9 font-mono text-xs"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
          <label className="flex cursor-pointer items-center gap-2 select-none">
            <input
              type="checkbox"
              checked={exportExcludeHidden}
              onChange={(e) => setExportExcludeHidden(e.target.checked)}
              className="size-3.5 accent-primary"
            />
            Skip hidden groups
          </label>
          <label className="flex cursor-pointer items-center gap-2 select-none">
            <input
              type="checkbox"
              checked={exportDedupeUrls}
              onChange={(e) => setExportDedupeUrls(e.target.checked)}
              className="size-3.5 accent-primary"
            />
            Remove duplicate stream URLs
          </label>
          {hasCheckedChannels && (
            <label className="flex cursor-pointer items-center gap-2 select-none">
              <input
                type="checkbox"
                checked={exportWorkingOnly}
                onChange={(e) => setExportWorkingOnly(e.target.checked)}
                className="size-3.5 accent-primary"
              />
              Only working channels
            </label>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            className="whitespace-nowrap"
            disabled={finalExport.channels.length === 0}
            onClick={handleDownloadFinalM3u}
          >
            <Download className="size-4" />
            Download final .m3u
          </Button>
          <Button
            variant="secondary"
            className="whitespace-nowrap"
            disabled={finalExport.channels.length === 0}
            onClick={() => void handleCopyFinalM3u()}
          >
            <Copy className="size-3.5" />
            Copy M3U
          </Button>
          <Button
            variant="secondary"
            className="whitespace-nowrap"
            disabled={finalExport.channels.length === 0 || savingLibrary}
            onClick={() => void handleSaveFinalToLibrary()}
          >
            {savingLibrary ? <Spinner className="size-3.5" /> : <Save className="size-3.5" />}
            Save to library
          </Button>
          <Button
            variant="ghost"
            className="whitespace-nowrap"
            disabled={finalExport.channels.length === 0}
            onClick={() => {
              setShowPreview((v) => {
                if (v) setShowFullPreview(false);
                return !v;
              });
            }}
          >
            <Code2 className="size-3.5" />
            {showPreview ? "Hide preview" : "Preview M3U"}
          </Button>
        </div>

        {showPreview && (
          <div className="overflow-hidden rounded-md border border-border bg-background">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1.5 text-[11px] text-muted-foreground tabular-nums">
              <span className="font-mono">
                {safeFileName(playlistName.trim() || "managed-playlist", "m3u")}
              </span>
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  {previewLines.truncated
                    ? `Previewing first 120 of ${previewLines.totalLines.toLocaleString()} lines (Download & Copy include all ${finalExport.channels.length.toLocaleString()} channels)`
                    : `Showing all ${previewLines.totalLines.toLocaleString()} lines (${finalExport.channels.length.toLocaleString()} channels)`}
                </span>
                {previewLines.truncated && (
                  <button
                    type="button"
                    onClick={() => setShowFullPreview(true)}
                    className="font-medium text-primary underline-offset-2 hover:underline"
                  >
                    Show all lines
                  </button>
                )}
                {showFullPreview && previewLines.totalLines > 120 && (
                  <button
                    type="button"
                    onClick={() => setShowFullPreview(false)}
                    className="font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  >
                    Collapse preview
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleCopyFinalM3u()}
                  className="font-medium text-foreground underline-offset-2 hover:underline"
                >
                  Copy full M3U
                </button>
              </div>
            </div>
            <pre className="max-h-64 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-foreground/90">
              {previewLines.text}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}

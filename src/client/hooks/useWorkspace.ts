import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { toast } from "vui";
import {
  LOCAL_SERVER_ID,
  apiUrl,
  archiveDownloadUrl,
  isPathWithinRoot,
  parentDir,
  type FsEntry,
  type PreparedArchiveResponse,
} from "../../shared/types";
import { createClipboxController, entryNameFromPath } from "../clipbox";
import { createIoQueryClient } from "../query";
import { getColumnFilter, getColumnVisibleEntries, resolveActiveColIdx } from "./columnFilters";
import { postJson, triggerDownload, uploadWithProgress, type useActivities } from "./useActivities";
import { createNavigationController, getSearchPrefixEnd, toUrlSearch } from "./useNavigation";
import { createServerSession } from "./useServerSession";

function itemCountLabel(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : `${count} ${plural}`;
}

export function createWorkspaceController({
  runActivity,
}: {
  runActivity: ReturnType<typeof useActivities>["runActivity"];
}) {
  let nav!: ReturnType<typeof createNavigationController>;
  let clipbox!: ReturnType<typeof createClipboxController>;
  let session!: ReturnType<typeof createServerSession>;
  const queryClient = createIoQueryClient(() => void session.actions.refreshServers());

  session = createServerSession({
    queryClient,
    getWatchedDirs: () => nav.store.get().columns.map((c) => c.path),
    getActivePath: () => nav.store.get().activePath,
    getSearch: () => {
      const state = nav.store.get();
      return toUrlSearch(state.search, state.columns, state.activePath);
    },
    onReset: (prevServerId) => nav.resetForServerSwitch(prevServerId),
    onReady: (targetPath, opts) => nav.loadChain(targetPath, opts),
    onWsEvent: (ev) => {
      if (ev.type === "changed") {
        void nav.refreshWatchedDir(ev.dir);
        return;
      }
      nav.actions.refreshAll();
      void clipbox.actions.refreshClipbox([ev.serverId]);
    },
    onServersConnected: () => void clipbox.actions.refreshClipbox(),
  });

  clipbox = createClipboxController({
    queryClient,
    getServers: session.getServers,
    refreshServers: session.actions.refreshServers,
    runActivity,
  });

  nav = createNavigationController({
    queryClient,
    initialLoading: session.initialServerId === LOCAL_SERVER_ID,
    getServerId: session.getServerId,
    getSessionSignal: session.getSessionSignal,
    rememberPath: session.rememberPath,
    onReconcileClipbox: (serverId, mutation) =>
      clipbox.actions.reconcileServerMutation(serverId, mutation),
  });

  const runEntryOp = async <T>({
    entries,
    summary,
    errorLabel,
    endpoint,
    onSuccess,
    extraFailureDirs,
  }: {
    entries: readonly FsEntry[];
    summary: string;
    errorLabel: string;
    endpoint: string;
    onSuccess: (
      value: T,
      targetPaths: string[],
    ) => { toastMessage: string; selectPath?: string; removedPaths?: string[] };
    extraFailureDirs?: (targetPaths: string[]) => string[];
  }) => {
    if (entries.length === 0) return;
    const serverId = session.getServerId();
    const signal = session.getSessionSignal();
    const targetPaths = entries.map((e) => e.path);
    const dirs = entries.map((e) => parentDir(e.path));

    const res = await runActivity({
      summary,
      errorLabel,
      run: ({ signal: actSignal }) =>
        postJson<T>(apiUrl(endpoint, serverId), { paths: targetPaths }, actSignal),
    });

    if (res.ok) {
      const outcome = onSuccess(res.value, targetPaths);
      toast(outcome.toastMessage);
      await nav.actions.applyMutation(
        { dirs, selectPath: outcome.selectPath, removedPaths: outcome.removedPaths },
        serverId,
      );
      return;
    }

    if (!signal.aborted && session.getServerId() === serverId) {
      await nav.actions.applyMutation(
        { dirs: [...dirs, ...(extraFailureDirs?.(targetPaths) ?? [])] },
        serverId,
      );
    }
  };

  const fileOps = {
    uploadFiles: async (dirPath: string, files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      const serverId = session.getServerId();
      const form = new FormData();
      form.set("dir", dirPath);
      for (const file of list) form.append("files", file);

      const res = await runActivity({
        summary:
          list.length === 1 ? `Uploading ${list[0]!.name}` : `Uploading ${list.length} files`,
        errorLabel: "Upload failed",
        run: ({ signal, setProgress }) =>
          uploadWithProgress<{ uploaded: FsEntry[] }>(apiUrl("/api/upload", serverId), form, {
            signal,
            onProgress: setProgress,
          }),
      });
      if (res.ok) {
        toast(
          res.value.uploaded.length === 1
            ? `Uploaded ${res.value.uploaded[0]!.name}`
            : `Uploaded ${res.value.uploaded.length} files`,
        );
      }
      await nav.actions.applyMutation({ dirs: [dirPath] }, serverId);
    },

    duplicateEntries: (entries: FsEntry[]) =>
      runEntryOp<{ entries: FsEntry[] }>({
        entries,
        summary: `Duplicating ${itemCountLabel(entries.length, entries[0]?.name ?? "", "items")}`,
        errorLabel: "Duplicate failed",
        endpoint: "/api/copy",
        onSuccess: (val) => ({
          toastMessage:
            entries.length === 1
              ? `Duplicated as ${val.entries[0]?.name ?? entries[0]!.name}`
              : `Duplicated ${entries.length} items`,
          selectPath:
            entries.length === 1 && nav.store.get().focused?.path === entries[0]!.path
              ? val.entries[0]?.path
              : undefined,
        }),
      }),

    deleteEntries: (entries: FsEntry[]) =>
      runEntryOp<{ ok: boolean }>({
        entries,
        summary: `Deleting ${itemCountLabel(entries.length, entries[0]?.name ?? "", "items")}`,
        errorLabel: "Delete failed",
        endpoint: "/api/delete",
        onSuccess: (_, targetPaths) => ({
          toastMessage: `Deleted ${itemCountLabel(entries.length, entries[0]?.name ?? "", "items")}`,
          removedPaths: targetPaths,
        }),
        extraFailureDirs: (targetPaths) =>
          nav.store
            .get()
            .columns.map((c) => c.path)
            .filter((p) => targetPaths.some((t) => isPathWithinRoot(p, t))),
      }),

    compressEntries: (entries: FsEntry[]) =>
      runEntryOp<FsEntry>({
        entries,
        summary: `Compressing ${itemCountLabel(entries.length, entries[0]?.name ?? "", "items")}`,
        errorLabel: "Compress failed",
        endpoint: "/api/compress",
        onSuccess: (val) => ({ toastMessage: `Compressed to ${val.name}` }),
      }),

    unzipEntries: (entries: FsEntry[]) =>
      runEntryOp<{ entries: FsEntry[] }>({
        entries,
        summary: `Unzipping ${itemCountLabel(entries.length, entries[0]?.name ?? "", "archives")}`,
        errorLabel: "Unzip failed",
        endpoint: "/api/unzip",
        onSuccess: (val) => ({
          toastMessage:
            val.entries.length === 1
              ? `Unzipped to ${val.entries[0]!.name}`
              : `Unzipped ${val.entries.length} archives`,
        }),
      }),

    downloadArchive: async (paths: string[]) => {
      const uniquePaths = [...new Set(paths)].filter((p) => p && p !== "/");
      if (uniquePaths.length === 0) return;
      const serverId = session.getServerId();
      const base =
        uniquePaths.length === 1
          ? entryNameFromPath(uniquePaths[0]!)
          : entryNameFromPath(parentDir(uniquePaths[0]!));

      const res = await runActivity({
        summary: `Preparing ${base && base !== "/" ? base : "archive"}.zip`,
        errorLabel: "Failed to prepare archive",
        run: async ({ signal }) => {
          const prepared = await postJson<PreparedArchiveResponse>(
            apiUrl("/api/archive/prepare", serverId),
            { paths: uniquePaths },
            signal,
          );
          if (signal.aborted) throw new DOMException("Aborted", "AbortError");
          return prepared;
        },
      });
      if (res.ok) {
        triggerDownload(archiveDownloadUrl(res.value.id, serverId), res.value.filename);
      }
    },
  };

  const mount = () => {
    const navCleanup = nav.mount();
    const clipboxCleanup = clipbox.mount();
    let lastCols = nav.store.get().columns;
    const unsubWatch = nav.store.subscribe(() => {
      const nextCols = nav.store.get().columns;
      if (nextCols === lastCols) return;
      lastCols = nextCols;
      session.syncWatchedDirs(nextCols.map((c) => c.path));
    });
    const sessionCleanup = session.mount();

    return () => {
      sessionCleanup();
      unsubWatch();
      navCleanup();
      clipboxCleanup();
      nav.abortAll();
      queryClient.clear();
    };
  };

  return {
    queryClient,
    session,
    nav,
    clipbox,
    fileOps,
    mount,
    actions: {
      ...session.actions,
      ...session.favoriteActions,
      ...nav.actions,
      ...fileOps,
      ...clipbox.actions,
    },
  };
}

export function useWorkspace({
  runActivity,
}: {
  runActivity: ReturnType<typeof useActivities>["runActivity"];
}) {
  const [ctrl] = useState(() => createWorkspaceController({ runActivity }));
  const sessionState = useSyncExternalStore(ctrl.session.store.subscribe, ctrl.session.store.get);
  const navState = useSyncExternalStore(ctrl.nav.store.subscribe, ctrl.nav.store.get);
  const clipboxItems = useSyncExternalStore(ctrl.clipbox.store.subscribe, ctrl.clipbox.store.get);

  useEffect(() => ctrl.mount(), [ctrl]);

  const {
    serverId,
    servers,
    serversLoading,
    configError,
    wsConnected,
    favorites,
    favoritesLoading,
    favoritesError,
    searches,
    aiConfigured,
    aiModel,
  } = sessionState;
  const {
    prefs,
    columns,
    focused,
    selection,
    inspectFolder,
    filters,
    loading,
    search,
    searchRootPath,
    searchEntries,
    searchFocusSeq,
    searchRefreshSeq,
  } = navState;
  const selectedPaths = selection.selectedPaths;

  const visibleEntriesByCol = useMemo(
    () => columns.map((col) => getColumnVisibleEntries(col, filters, prefs)),
    [columns, filters, prefs],
  );

  const activeContext = useMemo(() => {
    const colIdx = resolveActiveColIdx(columns, focused?.path ?? null);
    if (colIdx < 0) return { colIdx: -1, rowIdx: -1, entries: [] as FsEntry[] };
    const entries = visibleEntriesByCol[colIdx] ?? [];
    const rowIdx = focused ? entries.findIndex((e) => e.path === focused.path) : -1;
    return { colIdx, rowIdx, entries };
  }, [columns, focused, visibleEntriesByCol]);

  const activeFilter = useMemo(() => {
    const col = activeContext.colIdx >= 0 ? columns[activeContext.colIdx] : undefined;
    return col ? getColumnFilter(filters, col.path) : "";
  }, [activeContext.colIdx, columns, filters]);

  const searchPrefixEnd = useMemo(
    () => getSearchPrefixEnd(columns, searchRootPath),
    [columns, searchRootPath],
  );
  const searchNextColumnPath =
    searchPrefixEnd >= 0 ? columns[searchPrefixEnd + 1]?.path : undefined;

  const batchSelectedEntries = useMemo(() => {
    if (selectedPaths.length === 0) return [];
    const inSuffixCol =
      searchPrefixEnd >= 0 &&
      activeContext.colIdx > searchPrefixEnd &&
      focused?.path !== searchNextColumnPath;
    if (searchRootPath && !inSuffixCol && searchEntries.length > 0) {
      const byPath = new Map(searchEntries.map((e) => [e.path, e]));
      const hits = selectedPaths
        .map((p) => byPath.get(p))
        .filter((e): e is FsEntry => e !== undefined);
      if (hits.length === selectedPaths.length) return hits;
    }
    if (selectedPaths.length === 1 && focused && selectedPaths[0] === focused.path) {
      if (
        activeContext.colIdx >= 0 &&
        parentDir(focused.path) === columns[activeContext.colIdx]?.path
      ) {
        const activeVisible = visibleEntriesByCol[activeContext.colIdx] ?? [];
        return activeVisible.some((e) => e.path === focused.path) ? [focused] : [];
      }
      return [focused];
    }
    const colIdx = columns.findIndex((c) => c.path === parentDir(selectedPaths[0]!));
    if (colIdx === -1) return [];
    const set = new Set(selectedPaths);
    return (visibleEntriesByCol[colIdx] ?? []).filter((e) => set.has(e.path));
  }, [
    activeContext.colIdx,
    columns,
    focused,
    searchEntries,
    searchNextColumnPath,
    searchPrefixEnd,
    searchRootPath,
    selectedPaths,
    visibleEntriesByCol,
  ]);

  const favoritePaths = useMemo(() => new Set(favorites.map((f) => f.path)), [favorites]);

  return {
    queryClient: ctrl.queryClient,
    session: {
      serverId,
      servers,
      serversLoading,
      configError,
      activeServer: servers.find((s) => s.id === serverId),
      wsConnected,
      actions: ctrl.session.actions,
    },
    nav: {
      prefs,
      columns,
      visibleEntriesByCol,
      activeContext,
      batchSelectedEntries,
      focused,
      selectedPaths,
      inspectFolder,
      filters,
      filter: activeFilter,
      loading,
      search,
      searchRootPath,
      searchEntries,
      searchFocusSeq,
      searchRefreshSeq,
      actions: ctrl.nav.actions,
    },
    favorites: {
      items: favorites,
      loading: favoritesLoading,
      error: favoritesError,
      paths: favoritePaths,
      actions: ctrl.session.favoriteActions,
    },
    searches: {
      items: searches,
      aiConfigured,
      aiModel,
      actions: ctrl.session.searchActions,
    },
    clipbox: {
      items: clipboxItems,
      actions: ctrl.clipbox.actions,
    },
    fileOps: ctrl.fileOps,
  };
}

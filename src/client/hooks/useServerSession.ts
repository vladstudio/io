import type { QueryClient } from "@tanstack/react-query";
import { toast } from "vui";
import {
  LOCAL_SERVER,
  LOCAL_SERVER_ID,
  apiUrl,
  type FavoriteEntry,
  type FavoritesResponse,
  type HealthResponse,
  type RestartResponse,
  type SavedSearch,
  type SearchesResponse,
  type ServerInfo,
  type ServerWsMessage,
  type ServersResponse,
} from "../../shared/types";
import { favoritesQuery, queryKeys, searchesQuery, serversQuery } from "../query";
import {
  createAbortSlot,
  createStore,
  readUrlLocation,
  writeUrlLocation,
  type UrlSearchState,
} from "../store";
import { ApiError, fetchJson, isAbortError } from "./useActivities";

const DEFAULT_SERVERS: ServerInfo[] = [LOCAL_SERVER];
const EMPTY_FAVORITES: FavoriteEntry[] = [];
const EMPTY_SEARCHES: SavedSearch[] = [];

export interface ServerSessionState {
  serverId: string;
  servers: ServerInfo[];
  serversLoading: boolean;
  configError?: string;
  wsConnected: boolean;
  favorites: FavoriteEntry[];
  favoritesLoading: boolean;
  favoritesError: string | null;
  searches: SavedSearch[];
  aiConfigured: boolean;
  aiModel?: string;
}

export interface ServerSessionDeps {
  queryClient: QueryClient;
  getWatchedDirs: () => string[];
  getActivePath: () => string;
  getSearch?: () => UrlSearchState | null;
  onReset: (prevServerId: string) => void;
  onReady: (
    targetPath: string | null,
    opts: { replaceUrl: boolean; clearFilter: boolean; search?: UrlSearchState | null },
  ) => Promise<boolean> | void;
  onWsEvent: (
    ev: { type: "changed"; dir: string } | { type: "reconnected"; serverId: string },
  ) => void;
  onServersConnected: () => void;
}

function isServerReady(state: Pick<ServerSessionState, "serverId" | "servers">): boolean {
  const srv = state.servers.find((s) => s.id === state.serverId);
  return Boolean(srv && (srv.kind === "local" || srv.status === "connected"));
}

export function createServerSession(deps: ServerSessionDeps) {
  const { queryClient } = deps;
  const initial =
    typeof window !== "undefined" ? readUrlLocation() : { serverId: LOCAL_SERVER_ID, path: null };

  const store = createStore<ServerSessionState>({
    serverId: initial.serverId,
    servers: DEFAULT_SERVERS,
    serversLoading: true,
    wsConnected: true,
    favorites: EMPTY_FAVORITES,
    favoritesLoading: false,
    favoritesError: null,
    searches: EMPTY_SEARCHES,
    aiConfigured: false,
  });

  const lastPathByServer = new Map<string, string>();
  let pendingTargetPath: string | null = initial.path;
  let pendingClearFilter = initial.serverId !== LOCAL_SERVER_ID;
  let pendingSearch: UrlSearchState | null = initial.search ?? null;

  let mountedAc = new AbortController();
  let sessionAc = new AbortController();
  const connectSlot = createAbortSlot(() => sessionAc.signal);

  let favQueue: Promise<void> = Promise.resolve();
  let favPendingMutations = 0;
  let ws: WebSocket | null = null;
  let wsCleanup: (() => void) | null = null;
  let lastSentDirs: string[] | null = null;
  let prevConnected = new Set<string>();
  let restartingServer = false;

  const getServerId = () => store.get().serverId;
  const getSessionSignal = () => sessionAc.signal;
  const getServers = () => store.get().servers;
  const getServer = (id = getServerId()) => store.get().servers.find((s) => s.id === id);
  const rememberPath = (serverId: string, path: string) => {
    if (path) lastPathByServer.set(serverId, path);
  };
  const defaultPathFor = (id: string) =>
    lastPathByServer.get(id) ?? getServer(id)?.defaultPath ?? null;

  const syncConnected = (servers: readonly ServerInfo[]) => {
    const connected = new Set<string>();
    let added = false;
    for (const srv of servers) {
      if (srv.kind === "local" || srv.status === "connected") {
        connected.add(srv.id);
        if (!prevConnected.has(srv.id)) added = true;
      }
    }
    prevConnected = connected;
    if (added) deps.onServersConnected();
  };

  const syncFromCache = (serverId = getServerId()) => {
    const srvState = queryClient.getQueryState<ServersResponse>(queryKeys.servers());
    const servers = srvState?.data?.servers ?? DEFAULT_SERVERS;
    const serversLoading = srvState ? srvState.fetchStatus === "fetching" : true;
    const configError = srvState?.data?.configError;

    const favState = queryClient.getQueryState<FavoritesResponse>(queryKeys.favorites(serverId));
    const favorites = favState?.data?.favorites ?? EMPTY_FAVORITES;
    const favoritesLoading = favState?.fetchStatus === "fetching";
    const favoritesError =
      favState?.status === "error" && favState.fetchStatus !== "fetching"
        ? favState.error instanceof Error
          ? favState.error.message
          : "Failed to load favorites"
        : null;

    const searchState = queryClient.getQueryState<SearchesResponse>(queryKeys.searches());
    const searches = searchState?.data?.searches ?? EMPTY_SEARCHES;
    const aiConfigured = searchState?.data?.aiConfigured ?? false;
    const aiModel = searchState?.data?.aiModel;

    const prevServers = store.get().servers;
    store.set((s) => {
      if (
        s.serverId === serverId &&
        s.servers === servers &&
        s.serversLoading === serversLoading &&
        s.configError === configError &&
        s.favorites === favorites &&
        s.favoritesLoading === favoritesLoading &&
        s.favoritesError === favoritesError &&
        s.searches === searches &&
        s.aiConfigured === aiConfigured &&
        s.aiModel === aiModel
      ) {
        return s;
      }
      return {
        ...s,
        serverId,
        servers,
        serversLoading,
        configError,
        favorites,
        favoritesLoading,
        favoritesError,
        searches,
        aiConfigured,
        aiModel,
      };
    });
    if (servers !== prevServers && !mountedAc.signal.aborted) syncConnected(servers);
  };

  const patchServer = (info: ServerInfo) => {
    const cur = queryClient.getQueryData<ServersResponse>(queryKeys.servers());
    if (!cur) return;
    const idx = cur.servers.findIndex((srv) => srv.id === info.id);
    if (idx === -1) return;
    const servers = [...cur.servers];
    servers[idx] = info;
    queryClient.setQueryData<ServersResponse>(queryKeys.servers(), { ...cur, servers });
  };

  const refreshServers = async (): Promise<ServersResponse | null> => {
    try {
      const res = await queryClient.fetchQuery(serversQuery());
      return mountedAc.signal.aborted ? null : res;
    } catch {
      return null;
    }
  };

  const refreshSearches = async (): Promise<SearchesResponse | null> => {
    try {
      const res = await queryClient.fetchQuery(searchesQuery());
      return mountedAc.signal.aborted ? null : res;
    } catch {
      return null;
    }
  };

  const saveSearch = async (input: {
    name: string;
    kind: "filter" | "ai";
    query: string;
    regex?: boolean;
  }): Promise<boolean> => {
    try {
      const res = await fetchJson<SearchesResponse>("/api/searches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
        signal: mountedAc.signal,
      });
      if (!mountedAc.signal.aborted) {
        queryClient.setQueryData<SearchesResponse>(queryKeys.searches(), res);
      }
      toast(`Saved "${input.name.trim()}"`);
      return true;
    } catch (err) {
      if (isAbortError(err)) return false;
      toast.error(err instanceof Error ? err.message : "Failed to save search");
      return false;
    }
  };

  const deleteSearch = async (id: string): Promise<void> => {
    try {
      const res = await fetchJson<SearchesResponse>(
        `/api/searches?${new URLSearchParams({ id })}`,
        { method: "DELETE", signal: mountedAc.signal },
      );
      if (!mountedAc.signal.aborted) {
        queryClient.setQueryData<SearchesResponse>(queryKeys.searches(), res);
      }
    } catch (err) {
      if (isAbortError(err)) return;
      toast.error(err instanceof Error ? err.message : "Failed to delete search");
    }
  };

  const refreshFavorites = async (): Promise<void> => {
    if (favPendingMutations > 0) return;
    try {
      await queryClient.fetchQuery(favoritesQuery(getServerId()));
    } catch {
      // QueryCache records error state & reports 502s globally
    }
  };

  const toggleFavorites = (paths: string[], add: boolean): Promise<void> => {
    if (paths.length === 0) return Promise.resolve();
    const serverId = getServerId();
    const signal = sessionAc.signal;
    void queryClient.cancelQueries({ queryKey: queryKeys.favorites(serverId), exact: true });
    favPendingMutations += 1;

    const task = favQueue.then(async () => {
      try {
        if (signal.aborted || getServerId() !== serverId) return;
        const res = await fetchJson<FavoritesResponse>(apiUrl("/api/favorites", serverId), {
          method: add ? "POST" : "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paths }),
          signal,
        });
        if (!signal.aborted) {
          queryClient.setQueryData<FavoritesResponse>(queryKeys.favorites(serverId), res);
        }
        toast(
          `${add ? "Added" : "Removed"} ${paths.length === 1 ? "" : `${paths.length} `}${add ? "to" : "from"} favorites`,
        );
      } catch (err) {
        if (isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 502) void refreshServers();
        toast.error(
          err instanceof Error
            ? err.message
            : add
              ? "Failed to add favorite"
              : "Failed to remove favorite",
        );
      } finally {
        favPendingMutations = Math.max(0, favPendingMutations - 1);
      }
    });
    favQueue = task.catch(() => {});
    return task;
  };

  const stopWs = () => {
    wsCleanup?.();
    wsCleanup = null;
    ws = null;
    lastSentDirs = null;
  };

  const syncWatchedDirs = (dirs: string[], force = false) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (
      !force &&
      lastSentDirs &&
      lastSentDirs.length === dirs.length &&
      lastSentDirs.every((d, i) => d === dirs[i])
    ) {
      return;
    }
    lastSentDirs = [...dirs];
    ws.send(JSON.stringify({ type: "watch", dirs }));
  };

  const startWs = () => {
    stopWs();
    if (typeof WebSocket === "undefined") return;
    const wsServerId = getServerId();
    const signal = sessionAc.signal;
    let closed = false;
    let hasConnectedOnce = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 400;

    const setWsConnected = (wsConnected: boolean) =>
      store.set((s) => (s.wsConnected === wsConnected ? s : { ...s, wsConnected }));

    const scheduleReconnect = () => {
      retryTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 5000);
    };

    const connect = () => {
      if (closed || signal.aborted) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${proto}//${window.location.host}${apiUrl("/ws", wsServerId)}`);
      ws = socket;

      socket.onopen = () => {
        if (closed || signal.aborted) return socket.close();
        retryDelay = 400;
        setWsConnected(true);
        syncWatchedDirs(deps.getWatchedDirs(), true);
        if (hasConnectedOnce) {
          void refreshFavorites();
          void refreshSearches();
          deps.onWsEvent({ type: "reconnected", serverId: wsServerId });
        }
        hasConnectedOnce = true;
      };

      socket.onmessage = (ev) => {
        if (closed || signal.aborted) return;
        try {
          const msg = JSON.parse(String(ev.data)) as ServerWsMessage;
          if (msg.type === "changed") deps.onWsEvent({ type: "changed", dir: msg.dir });
          else if (msg.type === "favoritesChanged") void refreshFavorites();
          else if (msg.type === "searchesChanged") void refreshSearches();
        } catch {
          // ignore malformed event
        }
      };

      socket.onclose = () => {
        if (ws === socket) {
          ws = null;
          lastSentDirs = null;
        }
        if (closed || signal.aborted) return;
        setWsConnected(false);
        if (wsServerId === LOCAL_SERVER_ID) return scheduleReconnect();
        void refreshServers().then((res) => {
          if (closed || signal.aborted) return;
          if (res) {
            const srv = res.servers.find((item) => item.id === wsServerId);
            if (!srv || srv.status !== "connected") return;
          }
          scheduleReconnect();
        });
      };

      socket.onerror = () => {
        if (!closed) socket.close();
      };
    };

    connect();
    wsCleanup = () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      const socket = ws;
      ws = null;
      if (!socket) return;
      if (socket.readyState === WebSocket.OPEN) socket.close();
      else if (socket.readyState === WebSocket.CONNECTING) {
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        socket.onopen = () => socket.close();
      }
    };
  };

  const connectRemoteServer = async (srv: ServerInfo, toastOnError = false): Promise<boolean> => {
    const req = connectSlot.start();
    patchServer({ ...srv, status: "connecting", error: undefined });

    try {
      const res = await fetchJson<{ server: ServerInfo }>(
        `/api/servers/${encodeURIComponent(srv.id)}/connect`,
        { method: "POST", signal: req.signal },
      );
      if (req.signal.aborted) return false;
      patchServer(res.server);
      if (res.server.status !== "connected") {
        if (toastOnError) {
          toast.error(res.server.error || `Unable to connect to ${res.server.name}`);
        }
        return false;
      }
      return true;
    } catch (err) {
      if (req.signal.aborted || isAbortError(err)) {
        if (!mountedAc.signal.aborted && (req.isCurrent() || !connectSlot.hasActive())) {
          patchServer(srv);
        }
        return false;
      }
      const message = err instanceof Error ? err.message : "Failed to connect";
      patchServer({ ...srv, status: "error", error: message });
      if (toastOnError) toast.error(message);
      return false;
    } finally {
      req.done();
    }
  };

  const startConnection = (
    targetPath: string | null,
    opts: { replaceUrl: boolean; clearFilter: boolean; search?: UrlSearchState | null },
  ) => {
    startWs();
    void refreshFavorites();
    return deps.onReady(targetPath, opts);
  };

  const resetSession = (
    nextServerId: string,
    { rememberCurrent, clearFilter }: { rememberCurrent: boolean; clearFilter: boolean },
  ) => {
    const prevServerId = getServerId();
    const remembered = deps.getActivePath() || pendingTargetPath;
    if (rememberCurrent && remembered) lastPathByServer.set(prevServerId, remembered);

    connectSlot.abort();
    void queryClient.cancelQueries({ queryKey: queryKeys.favorites(prevServerId), exact: true });
    favPendingMutations = 0;
    sessionAc.abort();
    sessionAc = new AbortController();
    stopWs();
    pendingTargetPath = null;
    pendingClearFilter = clearFilter;
    pendingSearch = null;
    store.set((s) => ({ ...s, serverId: nextServerId, wsConnected: true }));
    syncFromCache(nextServerId);
    deps.onReset(prevServerId);
  };

  const activateServer = async (
    nextServerId: string,
    targetPath: string | null,
    {
      replaceUrl = false,
      rememberCurrent = true,
      clearFilter = true,
      search = null,
    }: {
      replaceUrl?: boolean;
      rememberCurrent?: boolean;
      clearFilter?: boolean;
      search?: UrlSearchState | null;
    } = {},
  ) => {
    if (getServerId() !== nextServerId) {
      resetSession(nextServerId, { rememberCurrent, clearFilter });
    } else {
      pendingClearFilter = clearFilter;
    }

    const knownSrv = getServer(nextServerId);
    pendingTargetPath = targetPath ?? knownSrv?.defaultPath ?? null;
    pendingSearch = search;
    writeUrlLocation(pendingTargetPath, nextServerId, replaceUrl, pendingSearch);

    const signal = sessionAc.signal;
    if (store.get().serversLoading || !knownSrv) {
      await refreshServers();
      if (signal.aborted || getServerId() !== nextServerId) return;
    }

    const srv = getServer(nextServerId);
    if (!srv) return;

    pendingTargetPath = pendingTargetPath ?? srv.defaultPath ?? null;
    if (srv.kind === "ssh" && srv.status !== "connected") {
      const ok = await connectRemoteServer(srv, false);
      if (!ok || signal.aborted || getServerId() !== nextServerId) return;
    }

    await startConnection(pendingTargetPath ?? srv.defaultPath ?? null, {
      replaceUrl: true,
      clearFilter: pendingClearFilter,
      search: pendingSearch,
    });
  };

  const reconnectServer = async () => {
    const targetServerId = getServerId();
    let srv = getServer(targetServerId);
    if (!srv) {
      await refreshServers();
      if (mountedAc.signal.aborted || getServerId() !== targetServerId) return;
      srv = getServer(targetServerId);
      if (!srv) return;
    }

    const signal = sessionAc.signal;
    const ok = await connectRemoteServer(srv, deps.getWatchedDirs().length > 0);
    if (!ok || signal.aborted || getServerId() !== targetServerId) return;

    const activePath = deps.getActivePath();
    const loc = !activePath ? readUrlLocation() : null;
    const targetPath =
      activePath || pendingTargetPath || loc?.path || defaultPathFor(targetServerId);
    const search = activePath
      ? (deps.getSearch?.() ?? null)
      : (pendingSearch ?? loc?.search ?? null);
    await startConnection(targetPath, { replaceUrl: true, clearFilter: !activePath, search });
  };

  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false);
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(true);
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });

  const probeHealth = async (
    targetServerId: string,
    signal: AbortSignal,
  ): Promise<{ ok: true; bootId?: string } | { ok: false; status?: number }> => {
    const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    try {
      const res = await fetch(apiUrl("/api/health", targetServerId), {
        cache: "no-store",
        signal: reqSignal,
      });
      if (!res.ok) return { ok: false, status: res.status };
      const data = (await res.json().catch(() => null)) as Partial<HealthResponse> | null;
      if (data?.ok === true) return { ok: true, bootId: data.bootId };
      return { ok: false, status: res.status };
    } catch {
      return { ok: false };
    }
  };

  const restartServer = async ({
    pollMs = 250,
    timeoutMs = 20_000,
  }: { pollMs?: number; timeoutMs?: number } = {}) => {
    if (restartingServer) return;
    const targetServerId = getServerId();
    const isLocal = targetServerId === LOCAL_SERVER_ID;
    const label = isLocal ? "IO" : (getServer(targetServerId)?.name ?? targetServerId);
    const signal = isLocal ? mountedAc.signal : sessionAc.signal;

    restartingServer = true;
    toast(`Restarting ${label}...`);

    try {
      const res = await fetchJson<RestartResponse>(apiUrl("/api/restart", targetServerId), {
        method: "POST",
        signal,
      });
      const oldBootId = res.bootId;
      const deadline = Date.now() + timeoutMs;
      let sawDown = false;

      if (!(await sleep(pollMs, signal))) return;

      while (Date.now() < deadline && !signal.aborted) {
        if (!isLocal && getServerId() !== targetServerId) return;

        const health = await probeHealth(targetServerId, signal);
        if (signal.aborted) return;

        if (health.ok) {
          const restarted = oldBootId
            ? Boolean(health.bootId && health.bootId !== oldBootId)
            : sawDown;
          if (restarted) {
            if (isLocal) {
              window.location.reload();
              return;
            }
            const curSrv = getServer(targetServerId);
            if (curSrv && curSrv.status !== "connected") {
              await connectRemoteServer(curSrv, false);
            }
            if (signal.aborted || getServerId() !== targetServerId) return;
            const activePath = deps.getActivePath();
            const loc = !activePath ? readUrlLocation() : null;
            const targetPath =
              activePath || pendingTargetPath || loc?.path || defaultPathFor(targetServerId);
            const search = activePath
              ? (deps.getSearch?.() ?? null)
              : (pendingSearch ?? loc?.search ?? null);
            await startConnection(targetPath, { replaceUrl: true, clearFilter: false, search });
            toast(`Restarted ${label}`);
            return;
          }
        } else {
          sawDown = true;
          if (!isLocal && health.status === 502) {
            const curSrv = getServer(targetServerId);
            if (curSrv) {
              const ok = await connectRemoteServer(curSrv, false);
              if (signal.aborted || getServerId() !== targetServerId) return;
              if (ok) continue;
            }
          }
        }

        if (!(await sleep(pollMs, signal))) return;
      }

      if (!signal.aborted) {
        toast.error(`Timed out waiting for ${label} to restart`);
      }
    } catch (err) {
      if (isAbortError(err) || signal.aborted) return;
      toast.error(err instanceof Error ? err.message : `Failed to restart ${label}`);
    } finally {
      restartingServer = false;
    }
  };

  const switchServer = async (nextServerId: string, targetPath?: string) => {
    if (nextServerId === getServerId()) {
      const active = getServer(nextServerId);
      if (active && active.status !== "connected" && active.status !== "connecting") {
        await reconnectServer();
      }
      return;
    }
    await activateServer(nextServerId, targetPath ?? defaultPathFor(nextServerId), {
      replaceUrl: false,
      rememberCurrent: true,
      clearFilter: true,
    });
  };

  const mount = () => {
    mountedAc = new AbortController();
    sessionAc = new AbortController();
    prevConnected = new Set();

    const unsubCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" && event.type !== "removed") return;
      const key = event.query.queryKey;
      if (
        key[0] === "servers" ||
        key[0] === "searches" ||
        (key[0] === "s" && key[1] === getServerId() && key[2] === "favorites")
      ) {
        syncFromCache();
      }
    });

    const onPopState = () => {
      const loc = readUrlLocation();
      const cur = store.get();
      if (loc.serverId !== cur.serverId) {
        void activateServer(loc.serverId, loc.path, {
          replaceUrl: true,
          rememberCurrent: false,
          clearFilter: true,
          search: loc.search ?? null,
        });
        return;
      }
      if (isServerReady(cur)) {
        void deps.onReady(loc.path, {
          replaceUrl: true,
          clearFilter: true,
          search: loc.search ?? null,
        });
      } else {
        pendingTargetPath = loc.path;
        pendingClearFilter = true;
        pendingSearch = loc.search ?? null;
      }
    };
    window.addEventListener("popstate", onPopState);

    const loc = readUrlLocation();
    syncFromCache(loc.serverId);
    syncConnected(store.get().servers);
    void refreshSearches();
    if (loc.serverId === LOCAL_SERVER_ID) {
      void refreshServers();
      void startConnection(loc.path, {
        replaceUrl: true,
        clearFilter: false,
        search: loc.search ?? null,
      });
    } else {
      void activateServer(loc.serverId, loc.path, {
        replaceUrl: true,
        rememberCurrent: false,
        clearFilter: true,
        search: loc.search ?? null,
      });
    }

    return () => {
      unsubCache();
      window.removeEventListener("popstate", onPopState);
      lastPathByServer.clear();
      mountedAc.abort();
      sessionAc.abort();
      connectSlot.abort();
      stopWs();
    };
  };

  return {
    store,
    initialServerId: initial.serverId,
    getServerId,
    getServers,
    getSessionSignal,
    rememberPath,
    syncWatchedDirs,
    mount,
    actions: {
      refreshServers,
      switchServer,
      reconnectServer,
      restartServer,
    },
    favoriteActions: {
      refreshFavorites,
      toggleFavorites,
    },
    searchActions: {
      refreshSearches,
      saveSearch,
      deleteSearch,
    },
  };
}

import { toast } from "vui";
import {
  LOCAL_SERVER,
  LOCAL_SERVER_ID,
  apiUrl,
  type FavoriteEntry,
  type FavoritesResponse,
  type ServerInfo,
  type ServerWsMessage,
  type ServersResponse,
} from "../../shared/types";
import { createAbortSlot, createStore, readUrlLocation, writeUrlLocation } from "../store";
import { ApiError, fetchJson, isAbortError } from "./useActivities";

export interface ServerSessionState {
  serverId: string;
  servers: ServerInfo[];
  serversLoading: boolean;
  configError?: string;
  wsConnected: boolean;
  favorites: FavoriteEntry[];
  favoritesLoading: boolean;
  favoritesError: string | null;
}

export interface ServerSessionDeps {
  getWatchedDirs: () => string[];
  getActivePath: () => string;
  onReset: () => void;
  onReady: (
    targetPath: string | null,
    opts: { replaceUrl: boolean; clearFilter: boolean },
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
  const initial =
    typeof window !== "undefined" ? readUrlLocation() : { serverId: LOCAL_SERVER_ID, path: null };

  const store = createStore<ServerSessionState>({
    serverId: initial.serverId,
    servers: [LOCAL_SERVER],
    serversLoading: true,
    wsConnected: true,
    favorites: [],
    favoritesLoading: false,
    favoritesError: null,
  });

  const lastPathByServer = new Map<string, string>();
  let pendingTargetPath: string | null = initial.path;
  let pendingClearFilter = initial.serverId !== LOCAL_SERVER_ID;

  let mountedAc = new AbortController();
  let sessionAc = new AbortController();
  const serversSlot = createAbortSlot(() => mountedAc.signal);
  const connectSlot = createAbortSlot(() => sessionAc.signal);
  const favSlot = createAbortSlot(() => sessionAc.signal);

  let favQueue: Promise<void> = Promise.resolve();
  let favPendingMutations = 0;
  let ws: WebSocket | null = null;
  let wsCleanup: (() => void) | null = null;
  let lastSentDirs: string[] | null = null;
  let inFlightServers: Promise<ServersResponse | null> | null = null;
  let prevConnected = new Set<string>();

  const getServerId = () => store.get().serverId;
  const getSessionSignal = () => sessionAc.signal;
  const getServers = () => store.get().servers;
  const rememberPath = (serverId: string, path: string) => {
    if (path) lastPathByServer.set(serverId, path);
  };
  const defaultPathFor = (id: string) =>
    lastPathByServer.get(id) ?? store.get().servers.find((s) => s.id === id)?.defaultPath ?? null;

  const syncConnected = () => {
    const connected = new Set<string>();
    let added = false;
    for (const srv of store.get().servers) {
      if (srv.kind === "local" || srv.status === "connected") {
        connected.add(srv.id);
        if (!prevConnected.has(srv.id)) added = true;
      }
    }
    prevConnected = connected;
    if (added) deps.onServersConnected();
  };

  const patchServer = (info: ServerInfo) => {
    store.set((s) => {
      const idx = s.servers.findIndex((srv) => srv.id === info.id);
      if (idx === -1) return s;
      const servers = [...s.servers];
      servers[idx] = info;
      return { ...s, servers };
    });
    syncConnected();
  };

  const refreshServers = (): Promise<ServersResponse | null> => {
    if (inFlightServers) return inFlightServers;
    const req = serversSlot.start();
    store.set((s) => (s.serversLoading ? s : { ...s, serversLoading: true }));

    const promise = fetchJson<ServersResponse>("/api/servers", { signal: req.signal })
      .then((res) => {
        if (req.signal.aborted) return null;
        store.set((s) => ({
          ...s,
          servers: res.servers,
          serversLoading: false,
          configError: res.configError,
        }));
        syncConnected();
        return res;
      })
      .catch((err) => {
        if (!isAbortError(err) && !req.signal.aborted) {
          store.set((s) => (s.serversLoading ? { ...s, serversLoading: false } : s));
        }
        return null;
      })
      .finally(() => {
        req.done();
        if (inFlightServers === promise) inFlightServers = null;
      });
    inFlightServers = promise;
    return promise;
  };

  const refreshFavorites = async () => {
    if (favPendingMutations > 0) return;
    const serverId = getServerId();
    const req = favSlot.start();
    store.set((s) => ({ ...s, favoritesLoading: true, favoritesError: null }));

    try {
      const res = await fetchJson<FavoritesResponse>(apiUrl("/api/favorites", serverId), {
        signal: req.signal,
      });
      if (!req.signal.aborted && favPendingMutations === 0 && getServerId() === serverId) {
        store.set((s) => ({
          ...s,
          favorites: res.favorites,
          favoritesLoading: false,
          favoritesError: null,
        }));
      }
    } catch (err) {
      if (
        isAbortError(err) ||
        req.signal.aborted ||
        favPendingMutations > 0 ||
        getServerId() !== serverId
      ) {
        return;
      }
      if (err instanceof ApiError && err.status === 502) void refreshServers();
      store.set((s) => ({
        ...s,
        favoritesLoading: false,
        favoritesError: err instanceof Error ? err.message : "Failed to load favorites",
      }));
    } finally {
      req.done();
    }
  };

  const toggleFavorites = (paths: string[], add: boolean): Promise<void> => {
    if (paths.length === 0) return Promise.resolve();
    const serverId = getServerId();
    const signal = sessionAc.signal;
    favSlot.abort();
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
        if (!signal.aborted && getServerId() === serverId) {
          store.set((s) => ({
            ...s,
            favorites: res.favorites,
            favoritesLoading: false,
            favoritesError: null,
          }));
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
    opts: { replaceUrl: boolean; clearFilter: boolean },
  ) => {
    startWs();
    void refreshFavorites();
    return deps.onReady(targetPath, opts);
  };

  const resetSession = (
    nextServerId: string,
    { rememberCurrent, clearFilter }: { rememberCurrent: boolean; clearFilter: boolean },
  ) => {
    const remembered = deps.getActivePath() || pendingTargetPath;
    if (rememberCurrent && remembered) lastPathByServer.set(getServerId(), remembered);

    connectSlot.abort();
    favSlot.abort();
    favPendingMutations = 0;
    sessionAc.abort();
    sessionAc = new AbortController();
    stopWs();
    pendingTargetPath = null;
    pendingClearFilter = clearFilter;
    store.set((s) => ({
      ...s,
      serverId: nextServerId,
      wsConnected: true,
      favorites: [],
      favoritesLoading: false,
      favoritesError: null,
    }));
    deps.onReset();
  };

  const activateServer = async (
    nextServerId: string,
    targetPath: string | null,
    {
      replaceUrl = false,
      rememberCurrent = true,
      clearFilter = true,
    }: { replaceUrl?: boolean; rememberCurrent?: boolean; clearFilter?: boolean } = {},
  ) => {
    if (getServerId() !== nextServerId) {
      resetSession(nextServerId, { rememberCurrent, clearFilter });
    } else {
      pendingClearFilter = clearFilter;
    }

    const knownSrv = store.get().servers.find((item) => item.id === nextServerId);
    pendingTargetPath = targetPath ?? knownSrv?.defaultPath ?? null;
    writeUrlLocation(pendingTargetPath, nextServerId, replaceUrl);

    const signal = sessionAc.signal;
    if (store.get().serversLoading || !knownSrv) {
      await refreshServers();
      if (signal.aborted || getServerId() !== nextServerId) return;
    }

    const srv = store.get().servers.find((item) => item.id === nextServerId);
    if (!srv) return;

    pendingTargetPath = pendingTargetPath ?? srv.defaultPath ?? null;
    if (srv.kind === "ssh" && srv.status !== "connected") {
      const ok = await connectRemoteServer(srv, false);
      if (!ok || signal.aborted || getServerId() !== nextServerId) return;
    }

    await startConnection(pendingTargetPath ?? srv.defaultPath ?? null, {
      replaceUrl: true,
      clearFilter: pendingClearFilter,
    });
  };

  const reconnectServer = async () => {
    const targetServerId = getServerId();
    let srv = store.get().servers.find((item) => item.id === targetServerId);
    if (!srv) {
      await refreshServers();
      if (mountedAc.signal.aborted || getServerId() !== targetServerId) return;
      srv = store.get().servers.find((item) => item.id === targetServerId);
      if (!srv) return;
    }

    const signal = sessionAc.signal;
    const ok = await connectRemoteServer(srv, deps.getWatchedDirs().length > 0);
    if (!ok || signal.aborted || getServerId() !== targetServerId) return;

    const activePath = deps.getActivePath();
    const targetPath =
      activePath || pendingTargetPath || readUrlLocation().path || defaultPathFor(targetServerId);
    await startConnection(targetPath, { replaceUrl: true, clearFilter: !activePath });
  };

  const switchServer = async (nextServerId: string, targetPath?: string) => {
    if (nextServerId === getServerId()) {
      const active = store.get().servers.find((s) => s.id === nextServerId);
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

    const onPopState = () => {
      const loc = readUrlLocation();
      const cur = store.get();
      if (loc.serverId !== cur.serverId) {
        void activateServer(loc.serverId, loc.path, {
          replaceUrl: true,
          rememberCurrent: false,
          clearFilter: true,
        });
        return;
      }
      if (isServerReady(cur)) {
        void deps.onReady(loc.path, { replaceUrl: true, clearFilter: true });
      } else {
        pendingTargetPath = loc.path;
        pendingClearFilter = true;
      }
    };
    window.addEventListener("popstate", onPopState);

    const loc = readUrlLocation();
    syncConnected();
    if (loc.serverId === LOCAL_SERVER_ID) {
      void refreshServers();
      void startConnection(loc.path, { replaceUrl: true, clearFilter: false });
    } else {
      void activateServer(loc.serverId, loc.path, {
        replaceUrl: true,
        rememberCurrent: false,
        clearFilter: true,
      });
    }

    return () => {
      window.removeEventListener("popstate", onPopState);
      lastPathByServer.clear();
      inFlightServers = null;
      mountedAc.abort();
      sessionAc.abort();
      serversSlot.abort();
      connectSlot.abort();
      favSlot.abort();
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
    },
    favoriteActions: {
      refreshFavorites,
      toggleFavorites,
    },
  };
}

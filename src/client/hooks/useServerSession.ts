import { MutationObserver, useQuery, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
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
import { readUrlLocation, writeUrlLocation, type UrlSearchState } from "../store";
import { ApiError, fetchJson, isAbortError } from "./useActivities";

const DEFAULT_SERVERS: ServerInfo[] = [LOCAL_SERVER];
const EMPTY_FAVORITES: FavoriteEntry[] = [];
const EMPTY_SEARCHES: SavedSearch[] = [];

export interface ServerSessionCallbacks {
  getActivePath: () => string;
  getSearch: () => UrlSearchState | null;
  onReset: (prevServerId: string) => void;
  onReady: (
    serverId: string,
    targetPath: string | null,
    opts: { replaceUrl: boolean; clearFilter: boolean; search?: UrlSearchState | null },
  ) => Promise<boolean> | void;
  onWsEvent: (
    ev: { type: "changed"; dir: string } | { type: "reconnected"; serverId: string },
  ) => void;
}

function isServerConnected(srv: ServerInfo | undefined): boolean {
  return Boolean(srv && (srv.kind === "local" || srv.status === "connected"));
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function probeHealth(
  targetId: string,
  signal: AbortSignal,
): Promise<{ ok: true; bootId?: string } | { ok: false; status?: number }> {
  try {
    const res = await fetch(apiUrl("/api/health", targetId), {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = (await res.json().catch(() => null)) as Partial<HealthResponse> | null;
    return data?.ok === true
      ? { ok: true, bootId: data.bootId }
      : { ok: false, status: res.status };
  } catch {
    return { ok: false };
  }
}

export function useServerSession(
  queryClient: QueryClient,
  watchedDirs: readonly string[],
  callbacks: ServerSessionCallbacks,
) {
  const cbRef = useRef(callbacks);
  cbRef.current = callbacks;
  const watchedDirsRef = useRef(watchedDirs);
  watchedDirsRef.current = watchedDirs;

  const [initialLoc] = useState(() =>
    typeof window !== "undefined" ? readUrlLocation() : { serverId: LOCAL_SERVER_ID, path: null },
  );
  const [serverId, setServerId] = useState(initialLoc.serverId);
  const [wsConnected, setWsConnected] = useState(true);
  const serverIdRef = useRef(serverId);
  serverIdRef.current = serverId;

  const serversRes = useQuery(serversQuery(), queryClient);
  const searchesRes = useQuery(searchesQuery(), queryClient);
  const servers = serversRes.data?.servers ?? DEFAULT_SERVERS;
  const activeServer = servers.find((s) => s.id === serverId);
  const activeReady = isServerConnected(activeServer);
  const favoritesRes = useQuery({ ...favoritesQuery(serverId), enabled: activeReady }, queryClient);

  const [ctrl] = useState(() => {
    let mountedAc = new AbortController();
    let sessionAc = new AbortController();
    let connectAc: AbortController | null = null;
    let restarting = false;
    let ws: WebSocket | null = null;
    let wsCleanup: (() => void) | null = null;
    let lastSentDirs: string[] | null = null;
    const lastPathByServer = new Map<string, string>();
    let pendingTarget = {
      path: initialLoc.path as string | null,
      clearFilter: initialLoc.serverId !== LOCAL_SERVER_ID,
      search: (initialLoc.search ?? null) as UrlSearchState | null,
    };

    const getServers = () =>
      queryClient.getQueryData<ServersResponse>(queryKeys.servers())?.servers ?? DEFAULT_SERVERS;
    const getServer = (id = serverIdRef.current) => getServers().find((s) => s.id === id);
    const rememberPath = (sid: string, path: string) => {
      if (path) lastPathByServer.set(sid, path);
    };
    const defaultPathFor = (id: string) =>
      lastPathByServer.get(id) ?? getServer(id)?.defaultPath ?? null;

    const patchServer = (info: ServerInfo) => {
      const cur = queryClient.getQueryData<ServersResponse>(queryKeys.servers());
      const idx = cur ? cur.servers.findIndex((srv) => srv.id === info.id) : -1;
      if (!cur || idx === -1) return;
      const next = [...cur.servers];
      next[idx] = info;
      queryClient.setQueryData<ServersResponse>(queryKeys.servers(), { ...cur, servers: next });
    };

    const refreshServers = () =>
      queryClient
        .fetchQuery(serversQuery())
        .then((res) => (mountedAc.signal.aborted ? null : res))
        .catch(() => null);

    const refreshSearches = () =>
      queryClient
        .fetchQuery(searchesQuery())
        .then((res) => (mountedAc.signal.aborted ? null : res))
        .catch(() => null);

    const refreshFavorites = async (): Promise<void> => {
      const sid = serverIdRef.current;
      if (queryClient.isMutating({ mutationKey: queryKeys.favoritesMutation(sid) }) > 0) return;
      await queryClient.fetchQuery(favoritesQuery(sid)).catch(() => {});
    };

    const toggleFavorites = (paths: string[], add: boolean): Promise<void> => {
      if (paths.length === 0) return Promise.resolve();
      const sid = serverIdRef.current;
      const signal = sessionAc.signal;
      void queryClient.cancelQueries({ queryKey: queryKeys.favorites(sid), exact: true });

      return new MutationObserver(queryClient, {
        mutationKey: queryKeys.favoritesMutation(sid),
        scope: { id: `favorites:${sid}` },
        mutationFn: async () => {
          if (signal.aborted || serverIdRef.current !== sid) return;
          const res = await fetchJson<FavoritesResponse>(apiUrl("/api/favorites", sid), {
            method: add ? "POST" : "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paths }),
            signal,
          });
          if (signal.aborted || serverIdRef.current !== sid) return;
          queryClient.setQueryData(queryKeys.favorites(sid), res);
          toast(
            `${add ? "Added" : "Removed"} ${paths.length === 1 ? "" : `${paths.length} `}${add ? "to" : "from"} favorites`,
          );
        },
      })
        .mutate()
        .catch((err) => {
          if (isAbortError(err)) return;
          if (err instanceof ApiError && err.status === 502) void refreshServers();
          toast.error(
            err instanceof Error
              ? err.message
              : add
                ? "Failed to add favorite"
                : "Failed to remove favorite",
          );
        });
    };

    const mutateSearches = async (url: string, init: RequestInit, fallbackError: string) => {
      try {
        const res = await fetchJson<SearchesResponse>(url, { ...init, signal: mountedAc.signal });
        if (!mountedAc.signal.aborted) queryClient.setQueryData(queryKeys.searches(), res);
        return true;
      } catch (err) {
        if (!isAbortError(err)) toast.error(err instanceof Error ? err.message : fallbackError);
        return false;
      }
    };

    const stopWs = () => {
      wsCleanup?.();
      wsCleanup = null;
      ws = null;
      lastSentDirs = null;
    };

    const syncWatchedDirs = (dirs: readonly string[], force = false) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (
        !force &&
        lastSentDirs?.length === dirs.length &&
        lastSentDirs.every((d, i) => d === dirs[i])
      ) {
        return;
      }
      lastSentDirs = [...dirs];
      ws.send(JSON.stringify({ type: "watch", dirs }));
    };

    const startWs = (wsServerId: string) => {
      stopWs();
      if (typeof WebSocket === "undefined") return;
      const signal = sessionAc.signal;
      let closed = false;
      let hasConnectedOnce = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let retryDelay = 400;

      const scheduleReconnect = () => {
        retryTimer = setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 5000);
      };

      const connect = () => {
        if (closed || signal.aborted) return;
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(
          `${proto}//${window.location.host}${apiUrl("/ws", wsServerId)}`,
        );
        ws = socket;

        socket.onopen = () => {
          if (closed || signal.aborted) return socket.close();
          retryDelay = 400;
          setWsConnected(true);
          syncWatchedDirs(watchedDirsRef.current, true);
          if (hasConnectedOnce) {
            void refreshFavorites();
            void refreshSearches();
            cbRef.current.onWsEvent({ type: "reconnected", serverId: wsServerId });
          }
          hasConnectedOnce = true;
        };

        socket.onmessage = (ev) => {
          if (closed || signal.aborted) return;
          try {
            const msg = JSON.parse(String(ev.data)) as ServerWsMessage;
            if (msg.type === "changed") cbRef.current.onWsEvent({ type: "changed", dir: msg.dir });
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
            const srv = res?.servers.find((item) => item.id === wsServerId);
            if (!res || srv?.status === "connected") scheduleReconnect();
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
          socket.onmessage = socket.onclose = socket.onerror = null;
          socket.onopen = () => socket.close();
        }
      };
    };

    const connectRemoteServer = async (srv: ServerInfo, toastOnError = false): Promise<boolean> => {
      connectAc?.abort();
      const ac = new AbortController();
      connectAc = ac;
      const signal = AbortSignal.any([sessionAc.signal, ac.signal]);
      patchServer({ ...srv, status: "connecting", error: undefined });

      try {
        const res = await fetchJson<{ server: ServerInfo }>(
          `/api/servers/${encodeURIComponent(srv.id)}/connect`,
          { method: "POST", signal },
        );
        if (signal.aborted) return false;
        patchServer(res.server);
        if (res.server.status !== "connected") {
          if (toastOnError)
            toast.error(res.server.error || `Unable to connect to ${res.server.name}`);
          return false;
        }
        return true;
      } catch (err) {
        if (signal.aborted || isAbortError(err)) {
          if (!mountedAc.signal.aborted && connectAc === ac) patchServer(srv);
          return false;
        }
        const message = err instanceof Error ? err.message : "Failed to connect";
        patchServer({ ...srv, status: "error", error: message });
        if (toastOnError) toast.error(message);
        return false;
      } finally {
        if (connectAc === ac) connectAc = null;
      }
    };

    const startConnection = (
      sid: string,
      targetPath: string | null,
      opts: { replaceUrl: boolean; clearFilter: boolean; search?: UrlSearchState | null },
    ) => {
      startWs(sid);
      return cbRef.current.onReady(sid, targetPath, opts);
    };

    const resumeCurrentTarget = (targetId: string, clearFilterWhenEmpty: boolean) => {
      const activePath = cbRef.current.getActivePath();
      const loc = !activePath ? readUrlLocation() : null;
      const targetPath = activePath || pendingTarget.path || loc?.path || defaultPathFor(targetId);
      const search = activePath
        ? cbRef.current.getSearch()
        : (pendingTarget.search ?? loc?.search ?? null);
      void refreshFavorites();
      return startConnection(targetId, targetPath, {
        replaceUrl: true,
        clearFilter: clearFilterWhenEmpty && !activePath,
        search,
      });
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
      if (serverIdRef.current !== nextServerId) {
        const prevId = serverIdRef.current;
        const remembered = cbRef.current.getActivePath() || pendingTarget.path;
        if (rememberCurrent && remembered) lastPathByServer.set(prevId, remembered);

        const inFlight = connectAc;
        connectAc = null;
        inFlight?.abort();
        const prevSrv = getServer(prevId);
        if (prevSrv?.status === "connecting") {
          patchServer({ ...prevSrv, status: "disconnected", error: undefined });
        }

        void queryClient.cancelQueries({ queryKey: queryKeys.favorites(prevId), exact: true });
        sessionAc.abort();
        sessionAc = new AbortController();
        stopWs();
        serverIdRef.current = nextServerId;
        setServerId(nextServerId);
        setWsConnected(true);
        cbRef.current.onReset(prevId);
      }

      const knownSrv = getServer(nextServerId);
      const initialPath = targetPath ?? knownSrv?.defaultPath ?? null;
      pendingTarget = { path: initialPath, clearFilter, search };
      writeUrlLocation(initialPath, nextServerId, replaceUrl, search);

      const signal = sessionAc.signal;
      if (!queryClient.getQueryData<ServersResponse>(queryKeys.servers()) || !knownSrv) {
        await queryClient.ensureQueryData(serversQuery()).catch(() => null);
        if (signal.aborted || serverIdRef.current !== nextServerId) return;
      }

      const srv = getServer(nextServerId);
      if (!srv) return;
      pendingTarget.path = pendingTarget.path ?? srv.defaultPath ?? null;
      if (srv.kind === "ssh" && srv.status !== "connected") {
        const ok = await connectRemoteServer(srv, false);
        if (!ok || signal.aborted || serverIdRef.current !== nextServerId) return;
      }

      await startConnection(nextServerId, pendingTarget.path ?? srv.defaultPath ?? null, {
        replaceUrl: true,
        clearFilter: pendingTarget.clearFilter,
        search: pendingTarget.search,
      });
    };

    const reconnectServer = async () => {
      const targetId = serverIdRef.current;
      let srv = getServer(targetId);
      if (!srv) {
        await refreshServers();
        if (mountedAc.signal.aborted || serverIdRef.current !== targetId) return;
        srv = getServer(targetId);
        if (!srv) return;
      }
      const signal = sessionAc.signal;
      const ok = await connectRemoteServer(srv, watchedDirsRef.current.length > 0);
      if (!ok || signal.aborted || serverIdRef.current !== targetId) return;
      await resumeCurrentTarget(targetId, true);
    };

    const restartServer = async ({
      pollMs = 250,
      timeoutMs = 20_000,
    }: { pollMs?: number; timeoutMs?: number } = {}) => {
      if (restarting) return;
      const targetId = serverIdRef.current;
      const isLocal = targetId === LOCAL_SERVER_ID;
      const label = isLocal ? "IO" : (getServer(targetId)?.name ?? targetId);
      const signal = isLocal ? mountedAc.signal : sessionAc.signal;

      restarting = true;
      toast(`Restarting ${label}...`);
      try {
        const { bootId: oldBootId } = await fetchJson<RestartResponse>(
          apiUrl("/api/restart", targetId),
          { method: "POST", signal },
        );
        const deadline = Date.now() + timeoutMs;
        let sawDown = false;
        if (!(await sleep(pollMs, signal))) return;

        while (Date.now() < deadline && !signal.aborted) {
          if (!isLocal && serverIdRef.current !== targetId) return;
          const health = await probeHealth(targetId, signal);
          if (signal.aborted) return;

          if (health.ok) {
            if (oldBootId ? Boolean(health.bootId && health.bootId !== oldBootId) : sawDown) {
              if (isLocal) return window.location.reload();
              const curSrv = getServer(targetId);
              if (curSrv && curSrv.status !== "connected") await connectRemoteServer(curSrv, false);
              if (signal.aborted || serverIdRef.current !== targetId) return;
              await resumeCurrentTarget(targetId, false);
              toast(`Restarted ${label}`);
              return;
            }
          } else {
            sawDown = true;
            if (!isLocal && health.status === 502) {
              const curSrv = getServer(targetId);
              if (curSrv) {
                const ok = await connectRemoteServer(curSrv, false);
                if (signal.aborted || serverIdRef.current !== targetId) return;
                if (ok) continue;
              }
            }
          }
          if (!(await sleep(pollMs, signal))) return;
        }
        if (!signal.aborted) toast.error(`Timed out waiting for ${label} to restart`);
      } catch (err) {
        if (!isAbortError(err) && !signal.aborted) {
          toast.error(err instanceof Error ? err.message : `Failed to restart ${label}`);
        }
      } finally {
        restarting = false;
      }
    };

    const switchServer = async (nextServerId: string, targetPath?: string) => {
      if (nextServerId === serverIdRef.current) {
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

    const mountEffect = () => {
      mountedAc = new AbortController();
      sessionAc = new AbortController();

      const onPopState = () => {
        const loc = readUrlLocation();
        const curId = serverIdRef.current;
        if (loc.serverId !== curId) {
          void activateServer(loc.serverId, loc.path, {
            replaceUrl: true,
            rememberCurrent: false,
            clearFilter: true,
            search: loc.search ?? null,
          });
        } else if (isServerConnected(getServer(curId))) {
          void cbRef.current.onReady(curId, loc.path, {
            replaceUrl: true,
            clearFilter: true,
            search: loc.search ?? null,
          });
        } else {
          pendingTarget = { path: loc.path, clearFilter: true, search: loc.search ?? null };
        }
      };

      if (typeof window !== "undefined") {
        window.addEventListener("popstate", onPopState);
        const loc = readUrlLocation();
        if (loc.serverId === LOCAL_SERVER_ID) {
          void startConnection(LOCAL_SERVER_ID, loc.path, {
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
      }

      return () => {
        if (typeof window !== "undefined") window.removeEventListener("popstate", onPopState);
        lastPathByServer.clear();
        mountedAc.abort();
        sessionAc.abort();
        connectAc?.abort();
        connectAc = null;
        stopWs();
      };
    };

    return {
      getSessionSignal: () => sessionAc.signal,
      rememberPath,
      syncWatchedDirs,
      mountEffect,
      actions: { refreshServers, switchServer, reconnectServer, restartServer },
      favoriteActions: { refreshFavorites, toggleFavorites },
      searchActions: {
        refreshSearches,
        saveSearch: async (input: {
          name: string;
          kind: "filter" | "ai";
          query: string;
          regex?: boolean;
        }) => {
          const ok = await mutateSearches(
            "/api/searches",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(input),
            },
            "Failed to save search",
          );
          if (ok) toast(`Saved "${input.name.trim()}"`);
          return ok;
        },
        deleteSearch: async (id: string) => {
          await mutateSearches(
            `/api/searches?${new URLSearchParams({ id })}`,
            { method: "DELETE" },
            "Failed to delete search",
          );
        },
      },
    };
  });

  useEffect(() => ctrl.mountEffect(), [ctrl]);
  useEffect(() => {
    ctrl.syncWatchedDirs(watchedDirs);
  }, [ctrl, watchedDirs]);

  return {
    serverId,
    serverIdRef,
    getSessionSignal: ctrl.getSessionSignal,
    servers,
    serversLoading: serversRes.isFetching,
    configError: serversRes.data?.configError,
    activeServer,
    wsConnected,
    favorites: activeReady ? (favoritesRes.data?.favorites ?? EMPTY_FAVORITES) : EMPTY_FAVORITES,
    favoritesLoading: activeReady && favoritesRes.isFetching,
    favoritesError:
      activeReady && favoritesRes.isError && !favoritesRes.isFetching
        ? favoritesRes.error instanceof Error
          ? favoritesRes.error.message
          : "Failed to load favorites"
        : null,
    searches: searchesRes.data?.searches ?? EMPTY_SEARCHES,
    aiConfigured: searchesRes.data?.aiConfigured ?? false,
    aiModel: searchesRes.data?.aiModel,
    rememberPath: ctrl.rememberPath,
    actions: ctrl.actions,
    favoriteActions: ctrl.favoriteActions,
    searchActions: ctrl.searchActions,
  };
}

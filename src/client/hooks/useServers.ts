import { useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "vui";
import {
  LOCAL_SERVER,
  LOCAL_SERVER_ID,
  type ServerInfo,
  type ServersResponse,
} from "../../shared/types";
import { fetchJson, isAbortError } from "./useActivities";
import { createStore, readUrlLocation, writeUrlLocation } from "./useColumns";

interface ServersState {
  serverId: string;
  initialPath: string | null;
  clearFilterOnInit: boolean;
  servers: ServerInfo[];
  serversLoading: boolean;
  configError?: string;
}

function createServersController() {
  const initial =
    typeof window !== "undefined" ? readUrlLocation() : { serverId: LOCAL_SERVER_ID, path: null };

  const store = createStore<ServersState>({
    serverId: initial.serverId,
    initialPath: initial.path,
    clearFilterOnInit: false,
    servers: [LOCAL_SERVER],
    serversLoading: true,
  });

  const lastPathByServer = new Map<string, string>();
  let activePath = "";
  let hasColumns = false;
  let mountedAc = new AbortController();
  let serversAc: AbortController | null = null;
  let connectAc: AbortController | null = null;

  const patchServer = (info: ServerInfo) => {
    store.set((s) => {
      const idx = s.servers.findIndex((srv) => srv.id === info.id);
      if (idx === -1) return s;
      const servers = [...s.servers];
      servers[idx] = info;
      return { ...s, servers };
    });
  };

  const defaultPathFor = (id: string) => {
    const srv = store.get().servers.find((item) => item.id === id);
    return lastPathByServer.get(id) ?? srv?.defaultPath ?? null;
  };

  const refreshServers = async (): Promise<ServersResponse | null> => {
    serversAc?.abort();
    const ac = new AbortController();
    serversAc = ac;
    store.set((s) => (s.serversLoading ? s : { ...s, serversLoading: true }));

    const signal = AbortSignal.any([mountedAc.signal, ac.signal]);
    try {
      const res = await fetchJson<ServersResponse>("/api/servers", { signal });
      if (signal.aborted) return null;
      store.set((s) => ({
        ...s,
        servers: res.servers,
        serversLoading: false,
        configError: res.configError,
      }));
      return res;
    } catch (err) {
      if (isAbortError(err) || signal.aborted) return null;
      store.set((s) => (s.serversLoading ? { ...s, serversLoading: false } : s));
      return null;
    } finally {
      if (serversAc === ac) serversAc = null;
    }
  };

  const connectRemoteServer = async (srv: ServerInfo, toastOnError = false): Promise<boolean> => {
    connectAc?.abort();
    const ac = new AbortController();
    connectAc = ac;
    patchServer({ ...srv, status: "connecting", error: undefined });

    const signal = AbortSignal.any([mountedAc.signal, ac.signal]);
    try {
      const res = await fetchJson<{ server: ServerInfo }>(
        `/api/servers/${encodeURIComponent(srv.id)}/connect`,
        { method: "POST", signal },
      );
      if (signal.aborted) return false;
      patchServer(res.server);
      if (res.server.status !== "connected") {
        if (toastOnError) {
          toast.error(res.server.error || `Unable to connect to ${res.server.name}`);
        }
        return false;
      }
      return true;
    } catch (err) {
      if (signal.aborted || isAbortError(err)) {
        if (!mountedAc.signal.aborted && (connectAc === ac || connectAc === null)) {
          patchServer(srv);
        }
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

  const activateServer = async (
    nextServerId: string,
    targetPath: string | null,
    {
      replaceUrl = false,
      rememberCurrent = true,
      clearFilterOnInit = true,
    }: { replaceUrl?: boolean; rememberCurrent?: boolean; clearFilterOnInit?: boolean } = {},
  ) => {
    const prev = store.get();
    if (rememberCurrent && activePath) {
      lastPathByServer.set(prev.serverId, activePath);
    }

    connectAc?.abort();
    connectAc = null;
    if (nextServerId !== prev.serverId) {
      activePath = "";
      hasColumns = false;
    }

    store.set((s) => ({
      ...s,
      serverId: nextServerId,
      initialPath: targetPath,
      clearFilterOnInit,
    }));
    writeUrlLocation(targetPath, nextServerId, replaceUrl);

    if (store.get().serversLoading || !store.get().servers.some((srv) => srv.id === nextServerId)) {
      await refreshServers();
      if (mountedAc.signal.aborted || store.get().serverId !== nextServerId) return;
    }

    const srv = store.get().servers.find((item) => item.id === nextServerId);
    if (!srv) return;

    const resolvedPath = targetPath ?? srv.defaultPath ?? null;
    if (resolvedPath !== targetPath) {
      store.set((s) => (s.serverId === nextServerId ? { ...s, initialPath: resolvedPath } : s));
    }

    if (srv.kind === "ssh" && srv.status !== "connected") {
      await connectRemoteServer(srv);
    }
  };

  const reconnectServer = async () => {
    const targetServerId = store.get().serverId;
    let srv = store.get().servers.find((item) => item.id === targetServerId);
    if (!srv) {
      await refreshServers();
      if (mountedAc.signal.aborted || store.get().serverId !== targetServerId) return;
      srv = store.get().servers.find((item) => item.id === targetServerId);
      if (!srv) return;
    }

    if (!hasColumns) {
      const fallbackPath = readUrlLocation().path ?? defaultPathFor(targetServerId);
      store.set((s) =>
        s.serverId === targetServerId && s.initialPath !== fallbackPath
          ? { ...s, initialPath: fallbackPath }
          : s,
      );
    }

    await connectRemoteServer(srv, hasColumns);
  };

  const switchServer = async (nextServerId: string, targetPath?: string) => {
    const cur = store.get();
    if (nextServerId === cur.serverId) {
      const active = cur.servers.find((s) => s.id === nextServerId);
      if (active && active.status !== "connected" && active.status !== "connecting") {
        await reconnectServer();
      }
      return;
    }
    await activateServer(nextServerId, targetPath ?? defaultPathFor(nextServerId), {
      replaceUrl: false,
      rememberCurrent: true,
    });
  };

  const reportWorkspacePath = (path: string, colsLoaded: boolean) => {
    activePath = path;
    hasColumns = colsLoaded;
    if (path) lastPathByServer.set(store.get().serverId, path);
  };

  const mount = () => {
    mountedAc = new AbortController();
    const loc = readUrlLocation();
    if (loc.serverId === LOCAL_SERVER_ID) {
      void refreshServers();
    } else {
      void activateServer(loc.serverId, loc.path, {
        replaceUrl: true,
        rememberCurrent: false,
        clearFilterOnInit: true,
      });
    }

    const onPopState = () => {
      const next = readUrlLocation();
      if (next.serverId !== store.get().serverId) {
        void activateServer(next.serverId, next.path, {
          replaceUrl: true,
          rememberCurrent: false,
          clearFilterOnInit: true,
        });
      }
    };
    window.addEventListener("popstate", onPopState);

    return () => {
      window.removeEventListener("popstate", onPopState);
      mountedAc.abort();
      serversAc?.abort();
      connectAc?.abort();
    };
  };

  return {
    store,
    mount,
    actions: {
      refreshServers,
      switchServer,
      reconnectServer,
      reportWorkspacePath,
    },
  };
}

export function useServers() {
  const [ctrl] = useState(createServersController);
  const state = useSyncExternalStore(ctrl.store.subscribe, ctrl.store.get);

  useEffect(() => ctrl.mount(), [ctrl]);

  return {
    ...state,
    activeServer: state.servers.find((s) => s.id === state.serverId),
    ...ctrl.actions,
  };
}

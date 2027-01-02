import {
  LOCAL_SERVER_ID,
  isPathWithinRoot,
  type FsEntry,
  type SortBy,
  type SortDir,
} from "../shared/types";

export interface ListQuery {
  showHidden: boolean;
  sortBy: SortBy;
  sortDir: SortDir;
}

export interface MutationResult {
  dirs: string[];
  selectPath?: string;
  removedPaths?: string[];
  entries?: FsEntry[];
}

export type SelectMode = "single" | "toggle" | "range";

export interface UrlSearchState {
  root: string;
  open?: string;
  query: string;
  kind: "filter" | "ai";
  regex?: boolean;
  ignored?: boolean;
}

export interface UrlLocation {
  serverId: string;
  path: string | null;
  search?: UrlSearchState;
}

const SEARCH_URL_KEYS = ["search", "open", "q", "regex", "ai", "ignored", "root"] as const;

export function sameUrlSearch(
  a: UrlSearchState | null | undefined,
  b: UrlSearchState | null | undefined,
): boolean {
  if ((a ?? null) === (b ?? null)) return true;
  if (!a || !b) return false;
  return (
    a.root === b.root &&
    a.open === b.open &&
    a.query === b.query &&
    a.kind === b.kind &&
    Boolean(a.regex) === Boolean(b.regex) &&
    Boolean(a.ignored) === Boolean(b.ignored)
  );
}

export function readUrlLocation(searchStr = window.location.search): UrlLocation {
  const params = new URLSearchParams(searchStr);
  const serverId = params.get("server")?.trim() || LOCAL_SERVER_ID;
  const rawPath = params.get("path");
  const rawSearch = params.get("search")?.trim();
  const rawOpen = params.get("open")?.trim();
  let path = rawPath;
  let search: UrlSearchState | undefined;
  if (rawSearch) {
    const root = rawSearch === "1" ? rawPath : rawSearch;
    if (root) {
      if (!path) path = root;
      const open =
        rawOpen &&
        isPathWithinRoot(rawOpen, root) &&
        Boolean(path) &&
        isPathWithinRoot(path!, rawOpen) &&
        rawOpen !== path
          ? rawOpen
          : undefined;
      const kind = params.get("ai") === "1" ? "ai" : "filter";
      search = {
        root,
        ...(open && { open }),
        query: params.get("q") ?? "",
        kind,
        ...(kind === "filter" && params.get("regex") === "1" && { regex: true }),
        ...(params.get("ignored") === "1" && { ignored: true }),
      };
    }
  }
  return {
    serverId,
    path,
    ...(search && { search }),
  };
}

export function writeUrlLocation(
  path: string | null,
  serverId: string,
  replace = false,
  search: UrlSearchState | null = null,
): void {
  const currentHref = `${window.location.pathname}${window.location.search}`;
  const params = new URLSearchParams(window.location.search);
  if (path) params.set("path", path);
  else params.delete("path");
  if (serverId === LOCAL_SERVER_ID) params.delete("server");
  else params.set("server", serverId);
  for (const key of SEARCH_URL_KEYS) params.delete(key);
  if (search) {
    params.set("search", search.root === path ? "1" : search.root);
    if (search.open && search.open !== path) params.set("open", search.open);
    if (search.query) params.set("q", search.query);
    if (search.kind === "ai") params.set("ai", "1");
    else if (search.regex) params.set("regex", "1");
    if (search.ignored) params.set("ignored", "1");
  }
  const qs = params.toString();
  const next = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  const curState =
    window.history.state && typeof window.history.state === "object"
      ? (window.history.state as { prevHref?: string | null })
      : null;

  if (replace) {
    window.history.replaceState({ prevHref: curState?.prevHref ?? null }, "", next);
  } else {
    window.history.pushState({ prevHref: currentHref }, "", next);
  }
}

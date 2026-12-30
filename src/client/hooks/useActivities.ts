import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "vui";

export interface ActivityItem {
  id: string;
  summary: string;
  progress?: number;
  cancelling: boolean;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(res.status, body?.error || `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return fetchJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export function isCancellationError(err: unknown): boolean {
  return isAbortError(err) || (err instanceof ApiError && err.status === 499);
}

export function addActivity(list: readonly ActivityItem[], item: ActivityItem): ActivityItem[] {
  return [...list, item];
}

export function updateActivity(
  list: readonly ActivityItem[],
  id: string,
  patch: Partial<Pick<ActivityItem, "summary" | "progress" | "cancelling">>,
): ActivityItem[] {
  let changed = false;
  const next = list.map((item) => {
    if (item.id !== id) return item;
    if (
      (patch.summary === undefined || patch.summary === item.summary) &&
      (!("progress" in patch) || patch.progress === item.progress) &&
      (patch.cancelling === undefined || patch.cancelling === item.cancelling)
    ) {
      return item;
    }
    changed = true;
    return { ...item, ...patch };
  });
  return changed ? next : (list as ActivityItem[]);
}

export function markActivityCancelling(list: readonly ActivityItem[], id: string): ActivityItem[] {
  return updateActivity(list, id, { cancelling: true });
}

export function removeActivity(list: readonly ActivityItem[], id: string): ActivityItem[] {
  const next = list.filter((item) => item.id !== id);
  return next.length === list.length ? (list as ActivityItem[]) : next;
}

export function triggerDownload(url: string, filename?: string): void {
  const link = document.createElement("a");
  link.href = url;
  if (filename) link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export interface ActivityContext {
  signal: AbortSignal;
  setSummary: (summary: string) => void;
  setProgress: (percent?: number) => void;
}

export type ActivityResult<T> =
  | { ok: true; value: T }
  | { ok: false; cancelled: boolean; error?: unknown };

export function uploadWithProgress<T>(
  url: string,
  formData: FormData,
  { signal, onProgress }: { signal?: AbortSignal; onProgress?: (percent: number) => void } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const xhr = new XMLHttpRequest();
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const onAbort = () => xhr.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.((ev.loaded / ev.total) * 100);
      }
    };

    xhr.onload = () => {
      cleanup();
      let body: unknown = null;
      try {
        body = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        body = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body as T);
        return;
      }
      const serverError =
        body && typeof body === "object" && "error" in body && typeof body.error === "string"
          ? body.error
          : undefined;
      const fallback =
        xhr.status === 413 ? "Upload exceeds size limit" : `Request failed (${xhr.status})`;
      reject(new ApiError(xhr.status, serverError || fallback));
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error("Network error during upload"));
    };

    xhr.onabort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };

    xhr.open("POST", url);
    xhr.send(formData);
  });
}

export function useActivities() {
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const controllersRef = useRef(new Map<string, AbortController>());
  const seqRef = useRef(0);

  useEffect(() => {
    const controllers = controllersRef.current;
    return () => {
      for (const ac of controllers.values()) ac.abort();
      controllers.clear();
    };
  }, []);

  const runActivity = useCallback(
    async <T>({
      summary,
      errorLabel,
      run,
    }: {
      summary: string;
      errorLabel?: string;
      run: (ctx: ActivityContext) => Promise<T>;
    }): Promise<ActivityResult<T>> => {
      const id = `act-${++seqRef.current}`;
      const ac = new AbortController();
      controllersRef.current.set(id, ac);
      setActivities((prev) => addActivity(prev, { id, summary, cancelling: false }));

      const setSummary = (next: string) => {
        setActivities((prev) => updateActivity(prev, id, { summary: next }));
      };
      const setProgress = (next?: number) => {
        const clamped =
          next === undefined ? undefined : Math.min(100, Math.max(0, Math.round(next)));
        setActivities((prev) => updateActivity(prev, id, { progress: clamped }));
      };

      try {
        const value = await run({ signal: ac.signal, setSummary, setProgress });
        return { ok: true, value };
      } catch (error) {
        const cancelled = ac.signal.aborted || isCancellationError(error);
        if (!cancelled && errorLabel) {
          toast.error(error instanceof Error ? error.message : errorLabel);
        }
        return { ok: false, cancelled, ...(cancelled ? {} : { error }) };
      } finally {
        controllersRef.current.delete(id);
        setActivities((prev) => removeActivity(prev, id));
      }
    },
    [],
  );

  const cancelActivity = useCallback((id: string) => {
    const ac = controllersRef.current.get(id);
    if (!ac || ac.signal.aborted) return;
    setActivities((prev) => markActivityCancelling(prev, id));
    ac.abort();
  }, []);

  return { activities, runActivity, cancelActivity };
}

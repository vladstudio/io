import { describe, expect, test } from "bun:test";
import {
  ApiError,
  addActivity,
  fetchJson,
  isCancellationError,
  markActivityCancelling,
  postJson,
  removeActivity,
  updateActivity,
  type ActivityItem,
} from "../src/client/hooks/useActivities";

describe("activities helpers", () => {
  test("adds, updates, marks cancelling, and removes activities immediately", () => {
    let list: ActivityItem[] = [];
    list = addActivity(list, { id: "a1", summary: "Uploading file.bin", cancelling: false });
    list = addActivity(list, { id: "a2", summary: "Preparing src.zip", cancelling: false });
    expect(list.map((a) => a.id)).toEqual(["a1", "a2"]);

    const unchanged = updateActivity(list, "a1", { summary: "Uploading file.bin" });
    expect(unchanged).toBe(list);

    list = updateActivity(list, "a1", { progress: 42 });
    expect(list[0]).toEqual({
      id: "a1",
      summary: "Uploading file.bin",
      progress: 42,
      cancelling: false,
    });

    list = markActivityCancelling(list, "a2");
    expect(list[1]?.cancelling).toBe(true);

    list = removeActivity(list, "a1");
    expect(list.map((a) => a.id)).toEqual(["a2"]);
    list = removeActivity(list, "a2");
    expect(list).toEqual([]);
    expect(removeActivity(list, "missing")).toBe(list);
  });

  test("identifies AbortError and HTTP 499 as cancellation", () => {
    expect(isCancellationError(new DOMException("Aborted", "AbortError"))).toBe(true);
    expect(isCancellationError(new ApiError(499, "Request aborted"))).toBe(true);
    expect(isCancellationError(new ApiError(400, "Invalid multipart form data"))).toBe(false);
    expect(isCancellationError(new Error("boom"))).toBe(false);
  });

  test("fetchJson and postJson parse JSON responses and throw ApiError with server message on error", async () => {
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/ok") {
          return Response.json({ method: req.method, body: await req.json() });
        }
        return Response.json({ error: "Custom failure" }, { status: 409 });
      },
    });
    try {
      const base = srv.url.toString().replace(/\/$/, "");
      const ok = await postJson<{ method: string; body: { a: number } }>(`${base}/ok`, { a: 1 });
      expect(ok).toEqual({ method: "POST", body: { a: 1 } });

      await expect(fetchJson(`${base}/fail`)).rejects.toMatchObject({
        status: 409,
        message: "Custom failure",
      });
    } finally {
      srv.stop(true);
    }
  });
});

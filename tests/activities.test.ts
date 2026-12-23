import { describe, expect, test } from "bun:test";
import {
  ApiError,
  addActivity,
  isCancellationError,
  markActivityCancelling,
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
});

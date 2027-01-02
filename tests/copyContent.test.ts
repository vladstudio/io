import { describe, expect, test } from "bun:test";
import { toast } from "vui";
import {
  MAX_COPY_IMAGE_BYTES,
  MAX_COPY_TEXT_BYTES,
  copyEntryContent,
  getCopyContentKind,
} from "../src/client/copyContent";
import type { FsEntry } from "../src/shared/types";

function makeEntry(name: string, overrides: Partial<FsEntry> = {}): FsEntry {
  return {
    name,
    path: `/work/${name}`,
    kind: "file",
    size: 128,
    mtimeMs: 1000,
    mode: 0o644,
    isHidden: name.startsWith("."),
    ...overrides,
  };
}

class FakeClipboardItem {
  constructor(public readonly data: Record<string, Blob | Promise<Blob>>) {}
}

function setupClipboardEnv({
  write,
  writeText,
  withClipboardItem = true,
  execCopyResult = false,
}: {
  write?: (items: FakeClipboardItem[]) => Promise<void>;
  writeText?: (text: string) => Promise<void>;
  withClipboardItem?: boolean;
  execCopyResult?: boolean;
}) {
  const prevFetch = globalThis.fetch;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;
  const prevClipboardItem = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const origError = toast.error;

  const toasts: { kind: "ok" | "error"; message: string }[] = [];
  const execCopies: string[] = [];

  // Spy on toast.error; vui's toast() is a function object whose .error is writable.
  toast.error = ((msg: string) => {
    toasts.push({ kind: "error", message: String(msg) });
    return "";
  }) as typeof toast.error;

  const clipboard = write || writeText ? { write, writeText } : undefined;
  Object.defineProperty(globalThis, "navigator", {
    value: clipboard ? { clipboard } : {},
    configurable: true,
    writable: true,
  });

  if (withClipboardItem) {
    (globalThis as { ClipboardItem: unknown }).ClipboardItem = FakeClipboardItem;
  } else {
    delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
  }

  let activeTextarea: { value: string; style: Record<string, string>; select: () => void } | null =
    null;
  (globalThis as { document: unknown }).document = {
    createElement: () => ({
      value: "",
      style: {},
      select() {},
    }),
    body: {
      appendChild: (el: typeof activeTextarea) => {
        activeTextarea = el;
      },
      removeChild: () => {
        activeTextarea = null;
      },
    },
    execCommand: (cmd: string) => {
      if (cmd === "copy" && activeTextarea) execCopies.push(activeTextarea.value);
      return execCopyResult;
    },
  };

  const cleanup = () => {
    globalThis.fetch = prevFetch;
    toast.error = origError;
    if (prevNavigator === undefined) delete (globalThis as { navigator?: unknown }).navigator;
    else {
      Object.defineProperty(globalThis, "navigator", {
        value: prevNavigator,
        configurable: true,
        writable: true,
      });
    }
    if (prevClipboardItem === undefined) {
      delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    } else {
      (globalThis as { ClipboardItem: unknown }).ClipboardItem = prevClipboardItem;
    }
    if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document: unknown }).document = prevDocument;
  };

  const setFetch = (fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) => {
    globalThis.fetch = fn as typeof fetch;
  };

  return { toasts, execCopies, setFetch, cleanup };
}

describe("copyContent", () => {
  test("getCopyContentKind resolves text, image, symlink, and exclusion boundaries", () => {
    // Text: explicit MIME, +json/+xml, octet-stream/missing MIME, and file symlinks
    expect(getCopyContentKind(makeEntry("dupes.md", { mime: "text/markdown" }))).toBe("text");
    expect(getCopyContentKind(makeEntry("feed.atom", { mime: "application/atom+xml" }))).toBe(
      "text",
    );
    expect(getCopyContentKind(makeEntry(".gitignore", { mime: "application/octet-stream" }))).toBe(
      "text",
    );
    expect(getCopyContentKind(makeEntry("Dockerfile"))).toBe("text");
    expect(getCopyContentKind(makeEntry("link.ts", { kind: "symlink", targetKind: "file" }))).toBe(
      "text",
    );

    // Images: browser-decodable raster & SVG by ext or MIME
    expect(getCopyContentKind(makeEntry("shot.png", { mime: "image/png" }))).toBe("image");
    expect(getCopyContentKind(makeEntry("icon.svg", { mime: "image/svg+xml" }))).toBe("image");
    expect(
      getCopyContentKind(
        makeEntry("img-link", { kind: "symlink", targetKind: "file", mime: "image/webp" }),
      ),
    ).toBe("image");

    // Excluded: dirs, broken symlinks, special files, media, archives, fonts, unknown application/*, .DS_Store, PSD
    for (const entry of [
      makeEntry("src", { kind: "dir" }),
      makeEntry("dir-link", { kind: "symlink", targetKind: "dir" }),
      makeEntry("broken.md", { kind: "symlink", broken: true }),
      makeEntry("sock", { kind: "other" }),
      makeEntry("movie.mp4", { mime: "video/mp4" }),
      makeEntry("doc.pdf", { mime: "application/pdf" }),
      makeEntry("archive.zip", { mime: "application/zip" }),
      makeEntry("font.woff2", { mime: "font/woff2" }),
      makeEntry("report.docx", {
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      makeEntry("data.sqlite", { mime: "application/octet-stream" }),
      makeEntry(".DS_Store", { mime: "application/octet-stream" }),
      makeEntry("design.psd", { mime: "image/vnd.adobe.photoshop" }),
    ]) {
      expect(getCopyContentKind(entry)).toBeNull();
    }
  });

  test("copyEntryContent writes text synchronously via ClipboardItem, scopes remote URL, and falls back on failure", async () => {
    let releaseFetch: (() => void) | null = null;
    const fetchedUrls: string[] = [];
    let writeCalledBeforeFetchSettled = false;
    let writtenText = "";

    const env = setupClipboardEnv({
      write: async (items) => {
        writeCalledBeforeFetchSettled = releaseFetch !== null;
        const blob = await items[0]!.data["text/plain"]!;
        writtenText = await blob.text();
      },
    });
    try {
      env.setFetch((input) => {
        fetchedUrls.push(String(input));
        return new Promise<Response>((resolve) => {
          releaseFetch = () => resolve(new Response("hello remote"));
        });
      });

      const entry = makeEntry("dupes.md", { mime: "text/markdown" });
      const pending = copyEntryContent(entry, "text", "hp");
      // Clipboard write must be invoked synchronously to preserve Safari user activation
      expect(writeCalledBeforeFetchSettled).toBe(true);
      expect(fetchedUrls).toEqual(["/api/s/hp/file?path=%2Fwork%2Fdupes.md&v=1000"]);

      releaseFetch!();
      await pending;
      expect(writtenText).toBe("hello remote");
      expect(env.toasts).toEqual([]);
    } finally {
      env.cleanup();
    }

    // Plain HTTP fallback (no navigator.clipboard): falls back to execCommand("copy")
    const httpEnv = setupClipboardEnv({ withClipboardItem: false, execCopyResult: true });
    try {
      httpEnv.setFetch(() => Promise.resolve(new Response("plain http text")));
      await copyEntryContent(makeEntry("note.txt"), "text");
      expect(httpEnv.execCopies).toEqual(["plain http text"]);
      expect(httpEnv.toasts).toEqual([]);
    } finally {
      httpEnv.cleanup();
    }
  });

  test("copyEntryContent rejects oversized, binary, and server-error files with clear errors", async () => {
    let fetches = 0;
    const env = setupClipboardEnv({
      write: async (items) => {
        await Promise.all(Object.values(items[0]!.data));
      },
    });
    try {
      env.setFetch(() => {
        fetches += 1;
        return Promise.resolve(new Response(new Uint8Array([0x61, 0x00, 0x62])));
      });

      // Oversized text and image abort before fetching
      await copyEntryContent(makeEntry("huge.log", { size: MAX_COPY_TEXT_BYTES + 1 }), "text");
      await copyEntryContent(makeEntry("huge.png", { size: MAX_COPY_IMAGE_BYTES + 1 }), "image");
      expect(fetches).toBe(0);
      expect(env.toasts.map((t) => t.message)).toEqual([
        "File is too large to copy",
        "Image is too large to copy",
      ]);

      // Binary NUL bytes surface the real error rather than a generic ClipboardItem error
      env.toasts.length = 0;
      await copyEntryContent(makeEntry("mystery"), "text");
      expect(env.toasts.map((t) => t.message)).toEqual(["Cannot copy binary file"]);

      // HTTP error surfaces the server's error message
      env.toasts.length = 0;
      env.setFetch(() =>
        Promise.resolve(Response.json({ error: "Permission denied" }, { status: 403 })),
      );
      await copyEntryContent(makeEntry("secret.txt"), "text");
      expect(env.toasts.map((t) => t.message)).toEqual(["Permission denied"]);
    } finally {
      env.cleanup();
    }
  });

  test("copyEntryContent handles PNG pass-through, SVG text fallback, and plain-HTTP image guard", async () => {
    // Plain HTTP without ClipboardItem gives a clear error instead of fetching
    let fetched = 0;
    const httpEnv = setupClipboardEnv({ withClipboardItem: false });
    try {
      httpEnv.setFetch(() => {
        fetched += 1;
        return Promise.resolve(new Response(new Uint8Array([1, 2, 3])));
      });
      await copyEntryContent(makeEntry("shot.png", { mime: "image/png" }), "image");
      expect(fetched).toBe(0);
      expect(httpEnv.toasts.map((t) => t.message)).toEqual([
        "Copying images requires HTTPS or localhost",
      ]);
    } finally {
      httpEnv.cleanup();
    }

    // PNG writes image/png directly without canvas conversion
    let capturedItem: FakeClipboardItem | null = null;
    const pngEnv = setupClipboardEnv({
      write: async (items) => {
        capturedItem = items[0]!;
        await Promise.all(Object.values(capturedItem.data));
      },
    });
    try {
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      pngEnv.setFetch(() =>
        Promise.resolve(new Response(pngBytes, { headers: { "Content-Type": "image/png" } })),
      );
      await copyEntryContent(makeEntry("shot.png", { mime: "image/png" }), "image");
      expect(Object.keys(capturedItem!.data)).toEqual(["image/png"]);
      const out = await capturedItem!.data["image/png"]!;
      expect(out.type).toBe("image/png");
      expect(new Uint8Array(await out.arrayBuffer())).toEqual(pngBytes);
      expect(pngEnv.toasts).toEqual([]);

      // SVG attaches both image/png and text/plain and cleanly surfaces fetch errors without unhandled rejections
      pngEnv.setFetch(() =>
        Promise.resolve(Response.json({ error: "Not found" }, { status: 404 })),
      );
      await copyEntryContent(makeEntry("icon.svg", { mime: "image/svg+xml" }), "image");
      expect(Object.keys(capturedItem!.data).sort()).toEqual(["image/png", "text/plain"]);
      expect(pngEnv.toasts.map((t) => t.message)).toEqual(["Not found"]);
    } finally {
      pngEnv.cleanup();
    }
  });
});

import { describe, expect, it, vi } from "vitest";
import { hydrateAttachmentHistory, resolveStoredPromptImages } from "./attachment-history.js";
import { createHash } from "node:crypto";
import type { UiMessage } from "@pi-desktop/shared";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import os from "node:os";

const activity = vi.hoisted(() => ({ active: 0, peak: 0 }));
vi.mock("node:fs/promises", async importOriginal => {
  const files = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...files,
    open: vi.fn(files.open),
    async realpath(path: string) {
      activity.active++;
      activity.peak = Math.max(activity.active, activity.peak);
      try { return await files.realpath(path); }
      finally { activity.active--; }
    },
  };
});

async function withTempDir(run: (path: string) => Promise<void>): Promise<void> {
  const path = await mkdtemp(join(os.tmpdir(), "test-attachment-history-"));
  try {
    await run(path);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

function userMessage(
  id: string,
  attachments: NonNullable<UiMessage["attachments"]>,
): UiMessage {
  return {
    id,
    role: "user",
    content: id,
    createdAt: new Date().toISOString(),
    attachments,
  };
}

describe("resolveStoredPromptImages", () => {
  it("resolves a shared image once per prompt in original order and checks the content identity", async () => {
    await withTempDir(async directory => {
      const bytes = Buffer.from("test image");
      const hash = createHash("sha256").update(bytes).digest("hex");
      await writeFile(join(directory, hash), bytes);
      const image = { kind: "image" as const, name: "one.png", path: "attachments/" + hash, size: bytes.length, storedImage: true };
      const middle = { kind: "file" as const, path: "review", name: "review" };
      const input = [image, middle, { ...image, name: "two.png" }];
      vi.mocked(open).mockClear();
      const resolved = await resolveStoredPromptImages(input, directory);
      expect(resolved?.map(item => item.name)).toEqual(["one.png", "review", "two.png"]);
      expect(resolved?.[0]?.data).toBe(bytes.toString("base64"));
      expect(resolved?.[1]).toBe(middle);
      expect(resolved?.[2]?.data).toBe(resolved?.[0]?.data);
      expect(resolved?.[0]).not.toHaveProperty("storedImage");
      expect(open).toHaveBeenCalledTimes(1);
      await writeFile(join(directory, hash), Buffer.alloc(bytes.length));
      await expect(resolveStoredPromptImages(input, directory)).rejects.toMatchObject({ errorCode: "INVALID_ARGUMENT" });
      await expect(resolveStoredPromptImages([{ ...image, path: "../" + hash }], directory)).rejects.toMatchObject({ errorCode: "INVALID_ARGUMENT" });
      await expect(resolveStoredPromptImages([image], undefined)).rejects.toMatchObject({ errorCode: "INVALID_ARGUMENT" });
    });
  });
});

describe("hydrateAttachmentHistory", () => {
  it("bounds simultaneous metadata reads across a long multi-image conversation", async () => {
    await withTempDir(async projectPath => {
      const history = Array.from({ length: 30 }, (_, index) => userMessage(String(index), [
        { kind: "image", name: "sample.png", ref: `sample-${index}.png` },
        { kind: "image", name: "extra.png", ref: `extra-${index}.png` },
      ]));
      activity.peak = 0;
      const restored = await hydrateAttachmentHistory(history, { projectPath, supportsVision: true });
      expect(activity.peak).toBeGreaterThan(0);
      expect(activity.peak).toBeLessThanOrEqual(4);
      expect(restored.map(message => message.attachments?.map(item => item.ref)))
        .toEqual(history.map(message => message.attachments?.map(item => item.ref)));
    });
  });

  it("reads a repeated image once per restore but charges each occurrence newest first", async () => {
    await withTempDir(async projectPath => {
      const ref = join(projectPath, "same.png");
      const image = { kind: "image" as const, ref, name: "same.png", mimeType: "image/png" };
      const history = [userMessage("older", [image]), userMessage("newer", [image, image])];
      const params = { projectPath, supportsVision: true, maxInlinedImageBytes: 8 };
      for (const value of ["abcd", "efgh"]) {
        await writeFile(ref, value);
        vi.mocked(open).mockClear();
        const restored = await hydrateAttachmentHistory(history, params);
        expect(open).toHaveBeenCalledTimes(1);
        expect(restored[0]!.attachments![0]!.data).toBeUndefined();
        expect(restored[0]!.content).toContain("same.png");
        expect(restored[1]!.attachments?.map(item => item.data)).toEqual(Array(2).fill(Buffer.from(value).toString("base64")));
      }
    });
  });

  it("restores only stored audio for audio-capable requests and shares the newest media budget", async () => {
    await withTempDir(async (tmp) => {
      const audio = "c".repeat(64);
      const movie = "d".repeat(64);
      const bytes = Buffer.from("stored audio");
      await writeFile(join(tmp, audio), bytes);
      await writeFile(join(tmp, movie), Buffer.alloc(8 * 1024 * 1024));
      const history = [
        userMessage("clip", [{ name: "clip.mp4", ref: `attachments/${movie}`, kind: "file", mimeType: "video/mp4" }]),
        userMessage("sound", [
          { name: "original.wav", ref: join(tmp, audio), kind: "file", mimeType: "audio/wav" },
          { name: "sound.wav", ref: `attachments/${audio}`, kind: "file", mimeType: "audio/wav" },
        ]),
      ];
      const native = await hydrateAttachmentHistory(history, {
        attachmentsDir: tmp, supportsVision: false, supportsVideo: true, supportsAudio: true,
      });
      expect(native[1]?.attachments?.[1]?.data).toEqual(bytes.toString("base64"));
      expect(native[1]?.attachments?.[0]?.data).toBeUndefined();
      expect(native[0]?.attachments?.[0]?.data).toBeUndefined();
      const textOnly = await hydrateAttachmentHistory(native, { attachmentsDir: tmp, supportsVision: true });
      expect(textOnly[1]?.attachments?.[1]?.data).toBeUndefined();
    });
  });

  it("restores a stored video only for a native video model", async () => {
    await withTempDir(async (tmp) => {
      const bytes = Buffer.from("test video");
      const hash = "a".repeat(64);
      await writeFile(join(tmp, hash), bytes);
      const history = [userMessage("clip", [
        { name: "clip.mp4", ref: `attachments/${hash}`, kind: "file", mimeType: "video/mp4" },
        { name: "clip.mov", ref: `attachments/${hash}`, kind: "file", mimeType: " Video/QuickTime; codecs=x" },
      ])];
      const native = await hydrateAttachmentHistory(history, {
        attachmentsDir: tmp, supportsVision: false, supportsVideo: true,
      });
      expect(native[0]?.attachments?.[0]?.data).toBe(bytes.toString("base64"));
      expect(native[0]?.attachments?.[1]).toMatchObject({ mimeType: "video/mov", data: bytes.toString("base64") });
      expect(history[0]?.attachments?.[1]?.mimeType).toBe(" Video/QuickTime; codecs=x");

      const incompatible = await hydrateAttachmentHistory(history, {
        attachmentsDir: tmp, supportsVision: true,
      });
      expect(incompatible[0]?.attachments?.[0]?.data).toBeUndefined();
    });
  });

  it("does not hydrate media through the image route or an unsupported stored MIME", async () => {
    await withTempDir(async (tmp) => {
      const hash = "f".repeat(64);
      await writeFile(join(tmp, hash), "test video");
      const history = [userMessage("clip", [
        { name: "clip.mp4", ref: join(tmp, hash), kind: "image", mimeType: " Video/MP4; codecs=x" },
        { name: "unknown.bin", ref: `attachments/${hash}`, kind: "file", mimeType: "video/unknown" },
      ])];
      const hydrated = await hydrateAttachmentHistory(history, {
        attachmentsDir: tmp, supportsVision: true, supportsVideo: true,
      });
      expect(hydrated[0]?.attachments?.map(item => item.data)).toEqual([undefined, undefined]);
    });
  });

  it("inlines image attachments when supportsVision is true and within per-image byte limits", async () => {
    await withTempDir(async (tmp) => {
      const imgPath = resolve(tmp, "sample.png");
      await writeFile(imgPath, "fake-png-bytes");
      const history = [
        userMessage("msg-1", [
          {
            name: "sample.png",
            ref: imgPath,
            kind: "image",
            mimeType: "image/png",
            size: 14,
          },
        ]),
      ];

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp,
        supportsVision: true,
      });

      expect(hydrated[0]?.attachments?.[0]?.data).toBe(
        Buffer.from("fake-png-bytes").toString("base64"),
      );
    });
  });

  it("does not let a pixel-limit rejection consume the history byte budget", async () => {
    await withTempDir(async (tmp) => {
      const olderBytes = Buffer.from("fake-png-bytes");
      const olderPath = resolve(tmp, "older.png");
      await writeFile(olderPath, olderBytes);
      const newerPath = resolve(tmp, "page.png");
      const header = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(header);
      header.write("IHDR", 12, "latin1");
      header.writeUInt32BE(780, 16);
      header.writeUInt32BE(14182, 20);
      await writeFile(newerPath, header);
      const history = [
        userMessage("older", [
          {
            name: "older.png",
            ref: olderPath,
            kind: "image",
            mimeType: "image/png",
            size: olderBytes.length,
          },
        ]),
        userMessage("newer", [
          {
            name: "page.png",
            ref: newerPath,
            kind: "image",
            mimeType: "image/png",
            size: header.length,
          },
        ]),
      ];

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp,
        supportsVision: true,
        // Fits either image alone, not both. The newer one is over 8000 px.
        maxInlinedImageBytes: 40,
      });

      expect(hydrated[1]?.attachments?.[0]?.data).toBeUndefined();
      expect(hydrated[1]?.content).toContain("page.png");
      expect(hydrated[0]?.attachments?.[0]?.data).toBe(olderBytes.toString("base64"));
    });
  });

  it("keeps the path fallback for an image past the pixel limit (#1913)", async () => {
    await withTempDir(async (tmp) => {
      const imgPath = resolve(tmp, "page.png");
      const header = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(header);
      header.write("IHDR", 12, "latin1");
      header.writeUInt32BE(780, 16);
      header.writeUInt32BE(14182, 20);
      await writeFile(imgPath, header);
      const history = [
        userMessage("msg-1", [
          { name: "page.png", ref: imgPath, kind: "image", mimeType: "image/png", size: 33 },
        ]),
      ];

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp,
        supportsVision: true,
      });

      expect(hydrated[0]?.attachments?.[0]?.data).toBeUndefined();
      expect(hydrated[0]?.content).toContain(imgPath);
    });
  });

  it("preserves historical image turns beyond ten messages when within the default byte budget", async () => {
    await withTempDir(async (tmp) => {
      const history: UiMessage[] = [];
      const payloads: string[] = [];
      for (let i = 1; i <= 12; i++) {
        const payload = `image-${i}`;
        const imgPath = resolve(tmp, `sample-${i}.png`);
        await writeFile(imgPath, payload);
        payloads.push(payload);
        history.push(
          userMessage(`msg-${i}`, [
            {
              name: `sample-${i}.png`,
              ref: imgPath,
              kind: "image",
              mimeType: "image/png",
              size: payload.length,
            },
          ]),
        );
      }

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp,
        supportsVision: true,
      });

      for (let i = 0; i < payloads.length; i++) {
        expect(hydrated[i]?.attachments?.[0]?.data).toBe(
          Buffer.from(payloads[i]!).toString("base64"),
        );
      }
    });
  });

  it("bounds actual aggregate bytes across many attachments in one message", async () => {
    await withTempDir(async (tmp) => {
      const attachments: NonNullable<UiMessage["attachments"]> = [];
      for (let i = 1; i <= 5; i++) {
        const imgPath = resolve(tmp, `burst-${i}.png`);
        await writeFile(imgPath, "x".repeat(100));
        attachments.push({
          name: `burst-${i}.png`,
          ref: imgPath,
          kind: "image",
          mimeType: "image/png",
          // Deliberately incorrect metadata must not bypass the actual byte budget.
          size: 1,
          ...(i === 1 ? { data: "stale-base64-must-be-cleared" } : {}),
        });
      }
      const history = [userMessage("msg-burst", attachments)];

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp,
        supportsVision: true,
        maxInlinedImageBytes: 250,
      });
      const result = hydrated[0];
      expect(result?.attachments?.map((attachment) => attachment.data)).toEqual([
        undefined,
        undefined,
        undefined,
        Buffer.from("x".repeat(100)).toString("base64"),
        Buffer.from("x".repeat(100)).toString("base64"),
      ]);
      for (let i = 1; i <= 3; i++) {
        expect(result?.content).toContain(`burst-${i}.png`);
        expect(result?.attachments?.[i - 1]?.ref).toContain(`burst-${i}.png`);
      }
    });
  });

  it("treats a zero history byte budget as no images inlined", async () => {
    await withTempDir(async (tmp) => {
      const imgPath = resolve(tmp, "sample.png");
      await writeFile(imgPath, "image");
      const history = [
        userMessage("msg-1", [
          {
            name: "sample.png",
            ref: imgPath,
            kind: "image",
            mimeType: "image/png",
            size: 5,
          },
        ]),
      ];

      const hydrated = await hydrateAttachmentHistory(history, {
        projectPath: tmp,
        supportsVision: true,
        maxInlinedImageBytes: 0,
      });

      expect(hydrated[0]?.attachments?.[0]?.data).toBeUndefined();
      expect(hydrated[0]?.content).toContain("sample.png");
    });
  });
});

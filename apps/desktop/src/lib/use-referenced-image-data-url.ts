import { useEffect, useState, type RefObject } from "react";
import { sessionAllows } from "./remote-session-safety";
import { useSlotSessionId } from "../plugins/renderer-slots/use-slots";
import { api } from "./api";
import { useAppStore } from "../stores/app-store";

/**
 * Module-level cache so revisiting the same message does not re-read the
 * file. The key includes workspace and MIME context so a reference cannot
 * show stale bytes after a project or selected image changes.
 */
const dataUrlCache = new Map<string, string>();
const inFlightReads = new Map<string, Promise<string | null>>();
const imageReadSubscribers = new Map<string, number>();
const pendingReadCancels = new Map<string, () => void>();
const DATA_URL_CACHE_ENTRIES = 50;
const DATA_URL_CACHE_MAX_BYTES = 40 * 1024 * 1024;
const MAX_CONCURRENT_IMAGE_READS = 4;
const IMAGE_VIEWPORT_MARGIN = "240px 0px";
let dataUrlCacheBytes = 0;
let activeImageReads = 0;
type QueuedImageRead = { run: () => void };
const pendingImageReads: QueuedImageRead[] = [];
const visibilityListeners = new Map<Element, Set<() => void>>();
let visibilityObserver: IntersectionObserver | undefined;

function cacheKey(workspaceRoot: string | null, ref: string, mimeType?: string): string {
  return `${workspaceRoot ?? ""}\u0000${ref}\u0000${mimeType ?? ""}`;
}

function getCachedDataUrl(key: string): string | undefined {
  const existing = dataUrlCache.get(key);
  if (existing !== undefined) {
    dataUrlCache.delete(key);
    dataUrlCache.set(key, existing);
  }
  return existing;
}

function rememberDataUrl(key: string, dataUrl: string) {
  const existing = dataUrlCache.get(key);
  if (existing !== undefined) {
    dataUrlCacheBytes -= existing.length;
    dataUrlCache.delete(key);
  }
  dataUrlCacheBytes += dataUrl.length;
  dataUrlCache.set(key, dataUrl);
  while (
    dataUrlCache.size > DATA_URL_CACHE_ENTRIES ||
    dataUrlCacheBytes > DATA_URL_CACHE_MAX_BYTES
  ) {
    const oldest = dataUrlCache.keys().next().value;
    if (oldest === undefined) break;
    const value = dataUrlCache.get(oldest);
    if (value !== undefined) dataUrlCacheBytes -= value.length;
    dataUrlCache.delete(oldest);
  }
}

function drainImageReads() {
  while (activeImageReads < MAX_CONCURRENT_IMAGE_READS && pendingImageReads.length > 0) {
    pendingImageReads.shift()?.run();
  }
}

function observeImageVisibility(element: Element, onVisible: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    onVisible();
    return () => {};
  }
  visibilityObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const listeners = visibilityListeners.get(entry.target);
      if (!listeners) continue;
      visibilityListeners.delete(entry.target);
      visibilityObserver?.unobserve(entry.target);
      if (visibilityListeners.size === 0) {
        visibilityObserver?.disconnect();
        visibilityObserver = undefined;
      }
      for (const listener of [...listeners]) listener();
    }
  }, { rootMargin: IMAGE_VIEWPORT_MARGIN });
  let listeners = visibilityListeners.get(element);
  if (!listeners) {
    listeners = new Set();
    visibilityListeners.set(element, listeners);
    visibilityObserver.observe(element);
  }
  listeners.add(onVisible);
  return () => {
    const current = visibilityListeners.get(element);
    if (!current) return;
    current.delete(onVisible);
    if (current.size > 0) return;
    visibilityListeners.delete(element);
    visibilityObserver?.unobserve(element);
    if (visibilityListeners.size === 0) {
      visibilityObserver?.disconnect();
      visibilityObserver = undefined;
    }
  };
}

function readImageDataUrlOnce(
  key: string,
  ref: string,
  mimeType: string | undefined,
  sessionId: string | undefined,
): { promise: Promise<string | null>; cancel: () => void } {
  const existing = inFlightReads.get(key);
  if (existing) {
    return {
      promise: existing,
      cancel: pendingReadCancels.get(key) ?? (() => {}),
    };
  }
  let resolveRead!: (value: string | null) => void;
  const promise = new Promise<string | null>((resolve) => {
    resolveRead = resolve;
  });
  let state: "queued" | "active" | "settled" | "cancelled" = "queued";
  let cancel: () => void = () => {};
  const task: QueuedImageRead = {
    run: () => {
      if (state !== "queued") return;
      state = "active";
      activeImageReads += 1;
      Promise.resolve()
        .then(() => api.fsReadImageDataUrl(ref, mimeType, sessionId))
        .then((result) => {
          const next = result?.kind === "image" && result.dataUrl ? result.dataUrl : null;
          if (next) rememberDataUrl(key, next);
          resolveRead(next);
        }, () => {
          resolveRead(null);
        })
        .finally(() => {
          state = "settled";
          activeImageReads -= 1;
          if (inFlightReads.get(key) === promise) inFlightReads.delete(key);
          if (pendingReadCancels.get(key) === cancel) pendingReadCancels.delete(key);
          drainImageReads();
        });
    },
  };
  cancel = () => {
    if (state !== "queued") return;
    state = "cancelled";
    const index = pendingImageReads.indexOf(task);
    if (index >= 0) pendingImageReads.splice(index, 1);
    if (inFlightReads.get(key) === promise) inFlightReads.delete(key);
    if (pendingReadCancels.get(key) === cancel) pendingReadCancels.delete(key);
    resolveRead(null);
  };
  inFlightReads.set(key, promise);
  pendingReadCancels.set(key, cancel);
  pendingImageReads.push(task);
  drainImageReads();
  return { promise, cancel };
}

function acquireImageRead(
  requestedKey: string,
  normalizedRef: string,
  mimeType: string | undefined,
  sessionId: string | undefined,
): { promise: Promise<string | null>; release: () => void } {
  imageReadSubscribers.set(requestedKey, (imageReadSubscribers.get(requestedKey) ?? 0) + 1);
  const read = readImageDataUrlOnce(requestedKey, normalizedRef, mimeType, sessionId);
  let released = false;
  return {
    promise: read.promise,
    release: () => {
      if (released) return;
      released = true;
      const remaining = (imageReadSubscribers.get(requestedKey) ?? 1) - 1;
      if (remaining > 0) {
        imageReadSubscribers.set(requestedKey, remaining);
        return;
      }
      imageReadSubscribers.delete(requestedKey);
      read.cancel();
    },
  };
}

/**
 * Load a contained image ref into a bounded data URL. Host containment
 * (workspace, scratch, attachments) is the gate; failures resolve to null.
 */
export function useReferencedImageDataUrl(
  ref: string | null | undefined,
  mimeType?: string,
  options?: {
    enabled?: boolean;
    target?: Element | null;
    targetRef?: RefObject<Element | null>;
  },
): string | null {
  const enabled = options?.enabled ?? true;
  const target = options?.target;
  const targetRef = options?.targetRef;
  const observesViewport = target !== undefined || targetRef !== undefined;
  const paneSessionId = useSlotSessionId();
  const sessionId = useAppStore((s) => paneSessionId || s.activeSessionId);
  const localToolsAllowed = useAppStore((s) => {
    const id = paneSessionId || s.activeSessionId;
    return sessionAllows(s.sessions.find((item) => item.id === id) ?? (id?.startsWith("remote:") ? { id } : undefined), "canUseLocalTools");
  });
  const workspaceRoot = useAppStore((s) => localToolsAllowed ? s.workspace?.path ?? null : null);
  const normalizedRef = typeof ref === "string" ? ref.trim() : "";
  const requestedKey = enabled && localToolsAllowed && normalizedRef && !/^(?:https?|data|blob):/i.test(normalizedRef)
    ? cacheKey(sessionId ? `${workspaceRoot ?? ""}:${sessionId}` : workspaceRoot, normalizedRef, mimeType)
    : null;
  const [visible, setVisible] = useState(() =>
    !observesViewport || typeof IntersectionObserver === "undefined" || typeof window === "undefined",
  );
  const [resolved, setResolved] = useState<{ key: string; dataUrl: string | null }>({
    key: "", dataUrl: null,
  });
  useEffect(() => {
    if (!requestedKey || visible || !observesViewport) return;
    if (dataUrlCache.has(requestedKey)) return;
    if (typeof IntersectionObserver === "undefined" || typeof window === "undefined") {
      setVisible(true);
      return;
    }
    const element = target ?? targetRef?.current ?? null;
    if (!element) {
      setVisible(true);
      return;
    }
    return observeImageVisibility(element, () => setVisible(true));
  }, [target, targetRef, requestedKey, visible, observesViewport]);
  useEffect(() => {
    if (!requestedKey) {
      setResolved((current) =>
        current.key === "" && current.dataUrl === null ? current : { key: "", dataUrl: null },
      );
      return;
    }
    const cached = getCachedDataUrl(requestedKey);
    if (cached !== undefined) {
      setResolved((current) =>
        current.key === requestedKey && current.dataUrl === cached ? current : { key: requestedKey, dataUrl: cached },
      );
      return;
    }
    if (!visible) return;
    let current = true;
    const subscription = acquireImageRead(requestedKey, normalizedRef, mimeType, sessionId);
    void subscription.promise.then((next) => {
      if (!current) return;
      setResolved((previous) =>
        previous.key === requestedKey && previous.dataUrl === next ? previous : { key: requestedKey, dataUrl: next },
      );
    });
    return () => {
      current = false;
      subscription.release();
    };
  }, [requestedKey, normalizedRef, mimeType, sessionId, visible]);
  if (!requestedKey) return null;
  const cached = dataUrlCache.get(requestedKey);
  if (cached !== undefined) return cached;
  return resolved.key === requestedKey && visible ? resolved.dataUrl : null;
}

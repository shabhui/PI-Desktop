import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { sessionAllows } from "../../../../lib/remote-session-safety";
import { api } from "../../../../lib/api";
import { useAppStore } from "../../../../stores/app-store";
import { isImageReference } from "../image-attachments";
import type { ComposerFileReference } from "../model";

export type ComposerImageSource =
  | { status: "ready"; src: string }
  | { status: "loading" | "error"; src?: never };

type PreviewRequest = {
  id: string;
  sessionId: string;
  workspaceRoot: string | null;
  restoreFocus: () => void;
};

/** Own transient attachment reads and preview selection, independently of drafts. */
export function useComposerImagePreview({
  references,
  value,
  sessionId,
  editorRef,
}: {
  references: ComposerFileReference[];
  value: string;
  sessionId: string;
  editorRef: RefObject<HTMLDivElement | null>;
}) {
  const currentSessionId = useAppStore((s) => s.activeSessionId ?? "");
  const workspaceRoot = useAppStore((s) => s.workspace?.path ?? null);
  const attachmentsAllowed = useAppStore((s) => sessionAllows(s.sessions.find((item) => item.id === sessionId) ?? (sessionId.startsWith("remote:") ? { id: sessionId } : undefined), "canAttach"));
  const visibleImages = useMemo(() => references.filter((reference) =>
    attachmentsAllowed && reference.sessionId === sessionId && isImageReference(reference) &&
    (!reference.token || value.includes(reference.token)),
  ), [references, sessionId, attachmentsAllowed, value]);
  const [request, setRequest] = useState<PreviewRequest | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState<{
    image: ComposerFileReference;
    workspaceRoot: string | null;
    generation: number;
    source: ComposerImageSource;
  } | null>(null);
  const valid = request != null && request.sessionId === currentSessionId &&
    request.sessionId === sessionId && request.workspaceRoot === workspaceRoot &&
    visibleImages.some((image) => image.id === request.id);
  useEffect(() => { if (!valid) setRequest(null); }, [valid]);
  const selectedId = valid ? request.id : hoveredId;
  const selected = selectedId && sessionId === currentSessionId
    ? visibleImages.find((image) => image.id === selectedId) : undefined;

  useEffect(() => {
    if (!selected) {
      setLoaded(null);
      return;
    }
    let current = true;
    const publish = (source: ComposerImageSource) => {
      if (current) setLoaded({ image: selected, workspaceRoot, generation, source });
    };
    void api.fsReadImageDataUrl(selected.path, selected.mimeType, sessionId).then(
      (result) => publish(result.kind === "image" && result.dataUrl
        ? { status: "ready", src: result.dataUrl } : { status: "error" }),
      () => publish({ status: "error" }),
    );
    return () => { current = false; };
  }, [selected, sessionId, workspaceRoot, generation]);
  const source: ComposerImageSource = loaded && loaded.image === selected &&
    loaded.workspaceRoot === workspaceRoot && loaded.generation === generation
    ? loaded.source : { status: "loading" };

  const open = useCallback((reference: ComposerFileReference) => {
    const store = useAppStore.getState();
    if (reference.sessionId !== (store.activeSessionId ?? "")) return;
    const editor = editorRef.current;
    if (!editor) return;
    const focused = document.activeElement;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
    const openingWorkspace = store.workspace?.path ?? null;
    setRequest({
      id: reference.id,
      sessionId: reference.sessionId,
      workspaceRoot: openingWorkspace,
      restoreFocus: () => {
        const current = useAppStore.getState();
        if (!editor.isConnected || (current.activeSessionId ?? "") !== reference.sessionId ||
          (current.workspace?.path ?? null) !== openingWorkspace) return;
        if (range && editor.contains(range.commonAncestorContainer)) {
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
        // Restoring a selection can focus its editing host; restore the control last.
        if (focused instanceof HTMLElement && focused.isConnected && (editor.contains(focused) || focused.closest(".composer-chip[data-image]"))) focused.focus();
        else editor.focus();
      },
    });
  }, [editorRef]);
  const close = useCallback(() => setRequest(null), []);
  const select = useCallback((id: string) => setRequest((current) => current ? { ...current, id } : null), []);
  const retry = useCallback(() => setGeneration((current) => current + 1), []);
  return {
    images: visibleImages,
    setHoveredId,
    hover: !valid && selected && source.status === "ready" ? { id: selected.id, src: source.src } : null,
    open,
    close,
    select,
    retry,
    preview: valid && request ? {
      ...request,
      images: visibleImages,
      source,
    } : null,
  };
}

export type ComposerImagePreviewController = ReturnType<typeof useComposerImagePreview>;

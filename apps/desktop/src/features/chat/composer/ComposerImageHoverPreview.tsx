import { useCallback, useEffect, useRef, type RefObject } from "react";
import { ImageHoverCard } from "../../../components/ImageHoverCard";
import type { ComposerImagePreviewController } from "./hooks/useComposerImagePreview";
import { useComposerImageHover } from "./hooks/useComposerImageHover";

/**
 * Hover preview for inline image chips. It stays a read-only card: clicking the
 * chip is what opens the modal preview.
 */
export function ComposerImageHover({ controller, editorRef }: {
  controller: ComposerImagePreviewController;
  editorRef: RefObject<HTMLDivElement | null>;
}) {
  const images = controller.images;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const idForToken = useCallback(
    (token: string) => imagesRef.current.find((image) => image.token === token)?.id ?? null,
    [],
  );
  const hover = useComposerImageHover(editorRef, idForToken);
  // The modal already shows the image; a card behind it would be noise.
  const target = controller.preview ? null : hover;
  const { setHoveredId } = controller;
  useEffect(() => {
    if (!target) return;
    setHoveredId(target.id);
    return () => setHoveredId(null);
  }, [target, setHoveredId]);
  return (
    <ImageHoverCard
      src={target && controller.hover?.id === target.id ? controller.hover.src : null}
      anchor={target?.anchor ?? null}
    />
  );
}

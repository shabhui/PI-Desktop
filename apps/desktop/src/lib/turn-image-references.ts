import type { MessageAttachment, UiMessage } from "@pi-desktop/shared";

type TurnImage = { name: string; ref: string; mimeType?: string };
export type TurnImageLookup = (name: string | null) => TurnImage | undefined;

const imageSuffix = /\.(?:png|jpe?g|webp|gif|svg|ico|bmp|avif)$/i;
const imageMime = /^image\/(?:png|jpeg|webp|gif|svg\+xml|x-icon|bmp|avif)$/i;
const blobRef = /^attachments\/[0-9a-f]{64}$/i;

function isImageName(name: string | null): name is string {
  return !!name && name.length <= 255 && imageSuffix.test(name) && !/[\\/:\p{Cc}]/u.test(name);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function createTurnImageLookup(
  tools: readonly UiMessage[],
  prompt?: readonly MessageAttachment[],
  response?: readonly MessageAttachment[],
): TurnImageLookup {
  let index: Map<string, TurnImage | null> | undefined;
  function build() {
    const images = new Map<string, TurnImage | null>();
    function add(path: unknown, mimeType?: unknown, uploadName?: string) {
      if (typeof path !== "string" || path.length > 4096 || /\p{Cc}/u.test(path)) return;
      const ref = path.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/([a-z]:\/)/i, "$1");
      if (/^(?:\/\/|~)|(?:^|\/)\.\.(?:\/|$)/.test(ref) || ref.replace(/^[a-z]:\//i, "").includes(":")) return;
      const name = blobRef.test(ref) ? uploadName : ref.slice(ref.lastIndexOf("/") + 1);
      if (!name || !isImageName(name) || (uploadName && name !== uploadName)) return;
      const previous = images.get(name);
      if (previous !== undefined && previous?.ref !== ref) {
        images.set(name, null);
        return;
      }
      const mime = typeof mimeType === "string" && imageMime.test(mimeType) ? mimeType.toLowerCase() : previous?.mimeType;
      images.set(name, { name, ref, ...(mime ? { mimeType: mime } : {}) });
    }
    for (const attachments of [prompt, response]) {
      for (const attachment of attachments ?? []) {
        if (attachment.kind === "image") add(attachment.ref, attachment.mimeType, attachment.name);
      }
    }
    for (const tool of tools) {
      if (tool.role !== "tool" || tool.parentToolCallId || tool.toolStatus !== "success" || tool.isError) continue;
      if (tool.toolName !== "Read" && tool.toolName !== "Write" && tool.toolName !== "GenerateImages") continue;
      const result = record(tool.toolResult);
      const details = record(result?.details) ?? result;
      if (tool.toolName === "GenerateImages") {
        if (details?.kind !== "generated-images" || !Array.isArray(details.results)) continue;
        for (const raw of details.results) {
          const item = record(raw);
          if (item?.status === "succeeded") add(item.path, item.mimeType);
        }
      } else {
        add(details?.path ?? record(tool.toolArgs)?.path);
      }
    }
    return images;
  }
  return name => {
    if (!isImageName(name)) return undefined;
    index ??= build();
    return index.get(name) ?? undefined;
  };
}

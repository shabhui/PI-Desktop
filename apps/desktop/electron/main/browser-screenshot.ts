export const SCREENSHOT_MAX_WIDTH = 1280;
export const SCREENSHOT_MAX_HEIGHT = 2048;
export const SCREENSHOT_MAX_CSS_DIMENSION = 1_000_000;
const SCREENSHOT_MAX_BYTES = 4 * 1024 * 1024;
export const BROWSER_SCREENSHOT_DEADLINE_MS = 10_000;

function screenshotTimeout(stage: string): Error & { code: string } {
  return Object.assign(
    new Error(`screenshot exceeded the ${BROWSER_SCREENSHOT_DEADLINE_MS}ms capture deadline during ${stage}`),
    { code: "TIMEOUT" },
  );
}

/** Attachment, capture and optional persistence consume one operation budget. */
export async function withBrowserScreenshotDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
  stage: string,
): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw screenshotTimeout(stage);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(screenshotTimeout(stage)), remaining);
      }),
      Promise.resolve().then(() => {
        if (Date.now() >= deadline) throw screenshotTimeout(stage);
        return operation();
      }),
    ]);
    if (Date.now() >= deadline) throw screenshotTimeout(stage);
    return value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Validate encoded size and JPEG framing before persisting or forwarding pixels. */
export function inspectScreenshotJpeg(data: unknown): { data: string; width: number; height: number } {
  if (typeof data !== "string" || !data || data.length > Math.ceil(SCREENSHOT_MAX_BYTES / 3) * 4 ||
      data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) {
    throw new Error("screenshot returned invalid or oversized base64 image data");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length < 16 || bytes.length > SCREENSHOT_MAX_BYTES || bytes.toString("base64") !== data ||
      bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) {
    throw new Error("screenshot returned an invalid or oversized JPEG image");
  }
  let position = 2;
  let width = 0;
  let height = 0;
  let hasFrame = false;
  let hasScan = false;
  while (position + 3 < bytes.length - 2) {
    if (bytes[position] !== 0xff) { position++; continue; }
    while (position < bytes.length && bytes[position] === 0xff) position++;
    const marker = bytes[position++];
    if (marker === 0xd9 || marker === 0xda) {
      if (marker === 0xda) hasScan = true;
      break;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (position + 1 >= bytes.length) break;
    const length = bytes.readUInt16BE(position);
    if (length < 2 || position + length > bytes.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3 || marker >= 0xc5 && marker <= 0xc7 ||
         marker >= 0xc9 && marker <= 0xcb || marker >= 0xcd && marker <= 0xcf) && length >= 7) {
      height = bytes.readUInt16BE(position + 3);
      width = bytes.readUInt16BE(position + 5);
      hasFrame = true;
    }
    position += length;
  }
  // Refuse malformed frames and excessive decoder allocations before nativeImage.
  if (!hasFrame || !hasScan || width < 1 || height < 1 || width * height > 16_777_216) {
    throw new Error("screenshot JPEG has no bounded image dimensions or pixel data");
  }
  return { data, width, height };
}

export function validatedJpeg(data: unknown): string {
  const shot = inspectScreenshotJpeg(data);
  if (shot.width > SCREENSHOT_MAX_WIDTH || shot.height > SCREENSHOT_MAX_HEIGHT) {
    throw new Error("screenshot JPEG exceeds output dimensions");
  }
  return shot.data;
}

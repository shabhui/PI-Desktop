import { link, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const ATTACHMENT_HASH = /^[0-9a-f]{64}$/i;

/** Give an extensionless attachment its media association without copying it. */
export async function openableMp4Path(
  dataDir: string,
  target: string,
  mimeType?: string,
): Promise<string> {
  const hash = basename(target);
  if (!ATTACHMENT_HASH.test(hash) || mimeType?.toLowerCase() !== "video/mp4") {
    return target;
  }
  let attachmentRoot: string;
  try {
    attachmentRoot = await realpath(join(dataDir, "attachments"));
  } catch {
    return target;
  }
  if (dirname(target) !== attachmentRoot) return target;

  const directory = join(dataDir, "openable-attachments");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) {
    throw new Error("attachment open directory is a symbolic link");
  }
  const alias = join(directory, `${hash.toLowerCase()}.mp4`);
  try {
    // Both names live under the same data root; a hard link needs no Windows
    // symlink privilege and retains the original bytes without copying them.
    await link(target, alias);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await lstat(alias, { bigint: true });
    if (existing.isSymbolicLink()) {
      // Keep aliases written by older versions usable.
      if ((await realpath(alias)) === target) return alias;
    } else if (existing.isFile()) {
      const original = await stat(target, { bigint: true });
      if (existing.dev === original.dev && existing.ino === original.ino) return alias;
    }
    throw new Error("attachment open path is already occupied");
  }
  return alias;
}

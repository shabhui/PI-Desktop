/** Provider settings checks must exercise source contracts, not stale dist output. */
import { resolve as resolveTypescript } from "./ts-import-hooks.mjs";

const sourcePackages = new Map([
  ["@pi-desktop/shared", new URL("../../../../packages/shared/src/index.ts", import.meta.url).href],
  ["@pi-desktop/i18n", new URL("../../../../packages/i18n/src/index.ts", import.meta.url).href],
]);

export async function resolve(specifier, context, next) {
  const source = sourcePackages.get(specifier);
  return source ? next(source, context) : resolveTypescript(specifier, context, next);
}

import type { MagpieApiStyle } from "@pi-desktop/shared";

export type MagpieCatalogModel = {
  id: string;
  name?: string;
  alias?: string;
  contextWindow?: number;
  apiStyle?: MagpieApiStyle;
};

export type MagpieCatalogGroup = {
  key: string;
  kind: "routes" | "supplier" | "other";
  supplier?: string;
  models: MagpieCatalogModel[];
};

const ROUTE_PREFIXES = new Set(["group", "auto", "any"]);
export const MAGPIE_PAGE_SIZE = 24;

export function magpieCatalogGroups(models: readonly MagpieCatalogModel[], query: string) {
  const needle = query.trim().toLowerCase();
  const routes: MagpieCatalogGroup = { key: "routes", kind: "routes", models: [] };
  const other: MagpieCatalogGroup = { key: "other", kind: "other", models: [] };
  const suppliers = new Map<string, MagpieCatalogGroup>();
  for (const model of models) {
    if (needle && ![model.id, model.name, model.alias].some(value => value?.toLowerCase().includes(needle))) continue;
    const separator = model.id.indexOf("/");
    const supplier = separator > 0 ? model.id.slice(0, separator) : "";
    if (!supplier) {
      other.models.push(model);
    } else if (ROUTE_PREFIXES.has(supplier)) {
      routes.models.push(model);
    } else {
      let group = suppliers.get(supplier);
      if (!group) {
        group = { key: `supplier:${supplier}`, kind: "supplier", supplier, models: [] };
        suppliers.set(supplier, group);
      }
      group.models.push(model);
    }
  }
  const ordered = [...suppliers.values()].sort((left, right) => left.key.localeCompare(right.key));
  if (routes.models.length) ordered.unshift(routes);
  if (other.models.length) ordered.push(other);
  return ordered;
}

export function magpieCatalogPage<Item>(items: readonly Item[], requestedPage: number) {
  const pages = Math.max(1, Math.ceil(items.length / MAGPIE_PAGE_SIZE));
  const page = Math.min(Math.max(0, requestedPage), pages - 1);
  const start = page * MAGPIE_PAGE_SIZE;
  return { items: items.slice(start, start + MAGPIE_PAGE_SIZE), page, pages };
}

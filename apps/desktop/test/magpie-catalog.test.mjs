import assert from "node:assert/strict";
import test from "node:test";
import { magpieCatalogGroups, magpieCatalogPage } from "../src/lib/magpie-catalog.ts";

const rows = [
  { id: "vendor2/a/b", name: "Beta" },
  { id: "auto/pro" },
  { id: "vendor1/pro", alias: "Preferred" },
  { id: "group/pro" },
  { id: "any/pro" },
  { id: "anyrouter/pro" },
  { id: "custom" },
  { id: "vendor2/pro" },
  { id: "Group/PRO" },
];

test("Magpie route models have their own group, without collapsing identically named supplier models", () => {
  const groups = magpieCatalogGroups(rows, "");
  assert.equal(groups[0].kind, "routes");
  assert.deepEqual(groups[0].models.map(model => model.id), ["auto/pro", "group/pro", "any/pro"]);
  assert.deepEqual(groups.find(group => group.supplier === "vendor2").models, [rows[0], rows[7]]);
  assert.deepEqual(groups.find(group => group.supplier === "anyrouter").models, [rows[5]]);
  assert.deepEqual(groups.find(group => group.supplier === "Group").models, [rows[8]]);
  assert.deepEqual(groups.find(group => group.kind === "other").models, [rows[6]]);
  assert.equal(new Set(groups.map(group => group.key)).size, groups.length);
  assert.equal(groups.flatMap(group => group.models).length, rows.length);
});

test("search spans the supplier, route, original wire ID, name and alias, without modifying IDs", () => {
  for (const [query, index] of [["  PREFERRED  ", 2], ["beta", 0], ["/A/B", 0], ["any/", 4]]) {
    assert.deepEqual(magpieCatalogGroups(rows, query).flatMap(group => group.models), [rows[index]]);
  }
  assert.deepEqual(magpieCatalogGroups(rows, "vendor2")[0].models, [rows[0], rows[7]]);
  assert.deepEqual(magpieCatalogGroups(rows, "no-such-model"), []);
});

test("a large catalog exposes only the requested page and clamps stale pages after filtering", () => {
  const models = Array.from({ length: 2048 }, (_, index) => ({ id: `supplier/${index}` }));
  const first = magpieCatalogPage(models, 0);
  assert.ok(first.items.length <= 32 && first.pages > 1);
  assert.deepEqual(magpieCatalogPage(models, 1).items[0], models[first.items.length]);
  assert.equal(magpieCatalogPage(models, 9999).items.at(-1), models.at(-1));
  assert.deepEqual(magpieCatalogPage([rows[0]], 25).items, [rows[0]]);
  assert.deepEqual(magpieCatalogPage([], 0).items, []);
});

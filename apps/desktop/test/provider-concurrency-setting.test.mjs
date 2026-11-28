import assert from "node:assert/strict";
import { register } from "node:module";
import { readFile } from "node:fs/promises";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const settingsModule = await import("../src/components/settings/provider-concurrency-setting.ts").catch(() => null);
const setupSource = await readFile(new URL("../src/components/settings/ProviderSetupDialog.tsx", import.meta.url), "utf8");
const accountSource = await readFile(new URL("../src/components/settings/VendorAccountDialog.tsx", import.meta.url), "utf8");
const saveAccountSource = await readFile(new URL("../src/components/settings/useVendorAccounts.ts", import.meta.url), "utf8");

test("provider concurrency input accepts blank or an integer from 1 through 256", () => {
  assert.ok(settingsModule, "the provider concurrency setting helper is available");
  const { parseProviderConcurrencyLimit } = settingsModule;
  assert.deepEqual(parseProviderConcurrencyLimit(""), { valid: true, value: undefined });
  assert.deepEqual(parseProviderConcurrencyLimit("1"), { valid: true, value: 1 });
  assert.deepEqual(parseProviderConcurrencyLimit("256"), { valid: true, value: 256 });
  for (const value of ["0", "257", "1.5", "1e2", "-1"]) {
    assert.deepEqual(parseProviderConcurrencyLimit(value), { valid: false }, value);
  }
});

test("clearing a saved provider limit sends zero while an unset limit stays omitted", () => {
  assert.ok(settingsModule, "the provider concurrency setting helper is available");
  const { providerConcurrencyLimitUpdate } = settingsModule;
  assert.equal(providerConcurrencyLimitUpdate("", 3), 0);
  assert.equal(providerConcurrencyLimitUpdate("", undefined), undefined);
  assert.equal(providerConcurrencyLimitUpdate("4", 3), 4);
  assert.equal(providerConcurrencyLimitUpdate("257", 3), undefined);
});

test("service and OAuth account editors save the same provider concurrency field", () => {
  for (const source of [setupSource, accountSource]) {
    assert.match(source, /ProviderConcurrencyLimitField/);
    assert.match(source, /maxConcurrentRequests/);
    assert.match(source, /providerConcurrencyLimitUpdate/);
  }
  assert.match(saveAccountSource, /maxConcurrentRequests: form\.maxConcurrentRequests/);
});

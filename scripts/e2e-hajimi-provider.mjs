#!/usr/bin/env node
// Isolated real-Host persistence contract; no credentials or provider requests.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { bindingForCustomModel } from "../packages/shared/dist/index.js";

const binary = resolveHostBinary();
const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "hajimi-host-"));
const host = new Host(binary, directory, { quiet: true });
try {
  await host.start();
  const create = (name, apiStyle) => host.call("providers.create", {
    name, apiStyle, authKind: "none", vendorKey: "custom", baseUrl: "https://synthetic.invalid/v1",
    defaultModelId: "gemini-fixture", models: [bindingForCustomModel("gemini-fixture")],
  });
  const { provider: ordinary } = await create("Unchanged ordinary fixture", "chat_completions");
  const { provider } = await create("Hajimi fixture", "hajimi_gemini");
  assert.equal(provider.apiStyle, "hajimi_gemini");
  await host.call("providers.update", { id: provider.id, name: "Edited Hajimi fixture" });
  await host.restart();
  const saved = (await host.call("providers.get", { id: provider.id })).provider;
  assert.equal(saved.apiStyle, "hajimi_gemini");
  assert.equal(saved.name, "Edited Hajimi fixture");
  assert.equal(saved.models[0].id, "gemini-fixture");
  assert.equal(saved.hasSecret, false);
  const unchanged = (await host.call("providers.get", { id: ordinary.id })).provider;
  assert.equal(unchanged.apiStyle, "chat_completions");
  assert.equal(unchanged.name, ordinary.name);
  console.log("PASS Hajimi real Host create/update/restart: explicit protocol and model retained; ordinary provider unchanged");
} finally {
  await host.stop();
  await rm(directory, { recursive: true, force: true });
}

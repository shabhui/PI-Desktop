import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { bindingForCustomModel, type ModelInfo, type ModelBinding } from "@pi-desktop/shared";
import { ModelSelectionPanes, useModelSelection } from "../../apps/desktop/src/components/settings/ModelSelectionPanes";

const initial = [
  { ...bindingForCustomModel("vendor/kept"), alias: "Deliberate alias", supportsImages: false, contextWindow: 252000 },
  bindingForCustomModel("offline/unlisted"),
  bindingForCustomModel("auto/pro"),
  ...Array.from({ length: 100 }, (_, index) => bindingForCustomModel(`vendor/chat-${index}`)),
];
const discovery: ModelInfo[] = ["auto/pro", "group/pro", "any/pro", "vendor/kept", "vendor/new",
  ...Array.from({ length: 800 }, (_, index) => `vendor/chat-${index}`),
].map(modelId => ({
  modelId, providerId: "magpie", displayName: modelId, source: "discovered", capabilities: ["text"],
  contextWindow: 100_000, magpieApiStyle: "responses",
}));

function SettingsFixture({ loading, capture }: { loading: boolean; capture: (draft: ModelBinding[]) => void }) {
  const [configured, setConfigured] = useState(initial);
  const source = { status: loading ? "loading" as const : "ready" as const, source: "remote" as const, models: discovery };
  const selection = useModelSelection(source, configured, setConfigured);
  capture(selection.bindingsToPersist);
  return <ModelSelectionPanes listTitle="Fixture gateway" discovery={source} selection={selection} magpieManaged />;
}

export function checkMagpieSettings() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let draft: ModelBinding[] = [];
  const click = (selector: string) => {
    const target = document.querySelector<HTMLElement>(selector);
    if (!target) throw new Error(`Missing Magpie control: ${selector}`);
    flushSync(() => target.click());
  };
  const choose = (modelId: string) => {
    const rows = Array.from(document.querySelectorAll(".magpie-model-list .magpie-model"));
    const input = rows.find(row => row.querySelector(".font-mono")?.textContent === modelId)?.querySelector("input");
    if (!input) throw new Error(`Missing Magpie model: ${modelId}`);
    flushSync(() => input.click());
  };
  try {
    const render = (loading: boolean) => flushSync(() => root.render(
      <SettingsFixture loading={loading} capture={current => { draft = current; }} />,
    ));
    render(true);
    if (!host.querySelector(".magpie-browse:disabled")) throw new Error("Do not let a stale catalog change the draft during refresh");
    render(false);
    const chosen = document.querySelectorAll(".provider-chosen-row");
    if (!chosen.length || chosen.length > 24 || document.querySelector(".provider-models-list, .provider-chosen-row-body input")) {
      throw new Error("Editing Magpie must not mount the full discovered or advanced model forms");
    }
    click(".magpie-settings-entry .magpie-browse");
    choose("auto/pro");
    choose("group/pro");
    click(".magpie-actions .btn-ghost");
    if (draft.length !== initial.length || draft[2]?.id !== "auto/pro") throw new Error("Cancel changed provider bindings");
    click(".magpie-settings-entry .magpie-browse");
    choose("auto/pro");
    choose("group/pro");
    click('.magpie-groups [data-kind="supplier"]');
    choose("vendor/new");
    click(".magpie-actions .btn-primary");
    if (draft.length !== initial.length + 1 || draft[0] !== initial[0] || draft[1] !== initial[1] ||
        draft.at(-2)?.id !== "group/pro" || draft.at(-1)?.id !== "vendor/new" ||
        draft.at(-1)?.contextWindow !== 100_000 || draft.some(model => model.id === "auto/pro")) {
      throw new Error("Applying a multi-group draft must keep overrides, offline bindings and exact new model IDs");
    }
    click(".magpie-settings-entry .magpie-browse");
    const dialog = document.querySelector<HTMLElement>(".magpie-catalog")!;
    flushSync(() => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    if (document.querySelector(".magpie-catalog") || !host.querySelector(".provider-chosen")) {
      throw new Error("Escape must leave only the Magpie catalog");
    }
  } finally {
    root.unmount();
    host.remove();
  }
}

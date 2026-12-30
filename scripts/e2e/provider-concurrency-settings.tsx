import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import type { ProviderPublic, ProviderUpdateInput } from "@pi-desktop/shared";
import { ProviderSetupDialog } from "../../apps/desktop/src/components/settings/ProviderSetupDialog";
import { VendorAccountDialog, type VendorAccountForm } from "../../apps/desktop/src/components/settings/VendorAccountDialog";
import { api } from "../../apps/desktop/src/lib/api";

declare global { var providerConcurrencySettingsProbe: () => Promise<unknown>; }
const assert = (value: unknown, message: string) => { if (!value) throw new Error(message); };
const frame = () => new Promise<void>((resolve) => {
  const timeout = setTimeout(resolve, 100);
  requestAnimationFrame(() => { clearTimeout(timeout); resolve(); });
});

function provider(id: string, maxConcurrentRequests?: number, authKind = "api_key_and_base_url"): ProviderPublic {
  return {
    id,
    name: id,
    vendorKey: authKind === "oauth" ? "openai-codex" : "custom",
    type: authKind === "oauth" ? "native" : "openai_compatible",
    protocol: authKind === "oauth" ? "openai" : "openai_compatible",
    enabled: true,
    authKind,
    apiStyle: authKind === "oauth" ? "openai_codex_responses" : "chat_completions",
    baseUrl: "http://127.0.0.1:9/v1",
    hasSecret: authKind !== "oauth",
    hasOauth: authKind === "oauth",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...(maxConcurrentRequests !== undefined ? { maxConcurrentRequests } : {}),
    models: [{
      id: "fixture-model",
      contextWindow: 32000,
      maxTokens: 4000,
      thinkingLevels: ["off"],
      defaultThinkingLevel: "off",
    }],
  };
}

globalThis.providerConcurrencySettingsProbe = async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: {
      en: { translation: catalogs.en },
      "zh-CN": { translation: catalogs["zh-CN"] },
    },
    interpolation: { escapeValue: false },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const updates: ProviderUpdateInput[] = [];
  let savedProvider: ProviderPublic | undefined;
  let savedAccount: VendorAccountForm | undefined;
  let serviceRow = provider("service-row", 2);
  let accountRow = provider("account-row", 3, "oauth");
  api.updateProvider = async (input) => {
    updates.push(structuredClone(input));
    const current = input.id === "service-row" ? serviceRow : accountRow;
    const next: ProviderPublic = { ...current, ...input };
    if (input.maxConcurrentRequests === 0) delete next.maxConcurrentRequests;
    serviceRow = input.id === "service-row" ? next : serviceRow;
    accountRow = input.id === "account-row" ? next : accountRow;
    return { provider: structuredClone(next) };
  };
  api.listProviderModels = async () => ({ models: [], source: "remote" });
  let key = 0;
  const renderService = (row: ProviderPublic) => flushSync(() => root.render(
    <I18nextProvider i18n={i18n}>
      <ProviderSetupDialog
        key={`service-${++key}`}
        provider={row}
        onClose={() => {}}
        onSaved={(saved) => { savedProvider = structuredClone(saved); }}
      />
    </I18nextProvider>,
  ));
  const renderAccount = (row: ProviderPublic) => flushSync(() => root.render(
    <I18nextProvider i18n={i18n}>
      <VendorAccountDialog
        key={`account-${++key}`}
        provider={row}
        initialName={row.name}
        onClose={() => {}}
        onSave={(form) => {
          savedAccount = structuredClone(form);
          if (form.maxConcurrentRequests === 0) {
            delete accountRow.maxConcurrentRequests;
          } else if (form.maxConcurrentRequests !== undefined) {
            accountRow = { ...accountRow, maxConcurrentRequests: form.maxConcurrentRequests };
          }
        }}
        saving={false}
      />
    </I18nextProvider>,
  ));
  const click = (element: HTMLElement | null | undefined) => {
    assert(element, "missing click target");
    flushSync(() => element!.click());
  };
  const button = (keyName: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((element) => element.getAttribute("aria-label") === i18n.t(keyName)
      || element.textContent?.trim() === i18n.t(keyName));
  const control = (keyName: string) => {
    const element = button(keyName);
    assert(element, `missing control ${keyName}`);
    return element;
  };
  const openLimit = (headerSelector: string): HTMLInputElement => {
    const advanced = [...document.querySelectorAll<HTMLButtonElement>(`${headerSelector} button`)]
      .find((element) => element.textContent?.trim() === i18n.t("settings.advancedSettings"));
    click(advanced);
    const input = document.querySelector<HTMLInputElement>(
      ".provider-advanced-dialog input[aria-invalid]",
    );
    assert(input, `${headerSelector}: concurrency limit input is missing`);
    return input;
  };
  const setValue = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const until = async (condition: () => boolean, label: string) => {
    const deadline = performance.now() + 5000;
    while (!condition()) {
      assert(performance.now() < deadline, `timed out: ${label}`);
      await frame();
    }
  };
  const closeAdvanced = () => click(control("settings.close"));
  const results: string[] = [];

  try {
    for (const locale of ["en", "zh-CN"]) {
      await i18n.changeLanguage(locale);
      serviceRow = provider("service-row", 2);
      accountRow = provider("account-row", 3, "oauth");
      const beforeSave = updates.length;
      renderService(serviceRow);
      const serviceInput = openLimit(".provider-setup-head-actions");
      assert(serviceInput.type === "text" && serviceInput.inputMode === "numeric" && serviceInput.value === "2",
        `${locale}: saved API provider limit did not load into a numeric text field`);
      setValue(serviceInput, "-");
      assert(serviceInput.value === "-" && serviceInput.getAttribute("aria-invalid") === "true",
        `${locale}: Chromium discarded or accepted an unfinished numeric value`);
      assert(control("settings.saveProvider").disabled,
        `${locale}: invalid API provider limit did not disable Save`);
      setValue(serviceInput, "4");
      assert(serviceInput.getAttribute("aria-invalid") !== "true", `${locale}: valid API provider limit stayed invalid`);
      closeAdvanced();
      click(control("settings.saveProvider"));
      await until(() => updates.length === beforeSave + 1, "API provider concurrency update");
      assert(updates.at(-1)?.maxConcurrentRequests === 4, `${locale}: API provider limit was not saved`);
      assert(savedProvider?.maxConcurrentRequests === 4, `${locale}: saved API provider did not retain its limit`);

      renderService(serviceRow);
      const reopenedServiceInput = openLimit(".provider-setup-head-actions");
      assert(reopenedServiceInput.value === "4", `${locale}: API provider limit did not reopen`);
      setValue(reopenedServiceInput, "");
      closeAdvanced();
      const beforeClear = updates.length;
      click(control("settings.saveProvider"));
      await until(() => updates.length === beforeClear + 1, "API provider concurrency clear");
      assert(updates.at(-1)?.maxConcurrentRequests === 0, `${locale}: API provider clear sentinel was not sent`);
      assert(serviceRow.maxConcurrentRequests === undefined, `${locale}: cleared API provider retained a limit`);

      renderService(serviceRow);
      const unsetServiceInput = openLimit(".provider-setup-head-actions");
      assert(unsetServiceInput.value === "", `${locale}: unset API provider reopened with a stale limit`);
      closeAdvanced();
      const beforeUnsetSave = updates.length;
      click(control("settings.saveProvider"));
      await until(() => updates.length === beforeUnsetSave + 1, "unset API provider save");
      assert(!("maxConcurrentRequests" in updates.at(-1)!), `${locale}: unset API provider sent a limit`);
      results.push(`${locale}:api-provider-invalid-save-reopen-clear-unlimited`);

      renderAccount(accountRow);
      const accountInput = openLimit(".vendor-account-head");
      assert(accountInput.type === "text" && accountInput.inputMode === "numeric" && accountInput.value === "3",
        `${locale}: OAuth account limit did not load`);
      setValue(accountInput, "257");
      assert(accountInput.getAttribute("aria-invalid") === "true" && control("settings.save").disabled,
        `${locale}: out-of-range OAuth account limit did not block Save`);
      setValue(accountInput, "5");
      closeAdvanced();
      savedAccount = undefined;
      click(control("settings.save"));
      await until(() => savedAccount?.maxConcurrentRequests === 5, "OAuth account concurrency update");

      renderAccount(accountRow);
      const reopenedAccountInput = openLimit(".vendor-account-head");
      assert(reopenedAccountInput.value === "5", `${locale}: OAuth account limit did not reopen`);
      setValue(reopenedAccountInput, "");
      closeAdvanced();
      savedAccount = undefined;
      click(control("settings.save"));
      await until(() => savedAccount?.maxConcurrentRequests === 0, "OAuth account concurrency clear");
      results.push(`${locale}:oauth-account-invalid-save-reopen-clear`);
    }
    return { ok: true, scenarios: results, updates: updates.length };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
};

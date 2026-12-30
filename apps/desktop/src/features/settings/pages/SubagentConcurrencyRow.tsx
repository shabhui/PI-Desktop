import { useTranslation } from "react-i18next";
import {
  isSubagentConcurrencyLimit,
  MAX_CONFIGURED_SUBAGENT_CONCURRENCY,
  normalizeSubagentConcurrencyLimit,
  type AppSettings,
} from "@pi-desktop/shared";
import { SettingsNumberRow } from "../primitives";

export function SubagentConcurrencyRow({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <SettingsNumberRow
      title={t("settings.maxSubagentConcurrency")}
      description={t("settings.maxSubagentConcurrencyDesc")}
      invalidMessage={t("settings.maxSubagentConcurrencyInvalid")}
      saveError={t("settings.maxSubagentConcurrencySaveError")}
      limit={normalizeSubagentConcurrencyLimit(settings.maxSubagentConcurrency)}
      min={1}
      max={MAX_CONFIGURED_SUBAGENT_CONCURRENCY}
      isValid={isSubagentConcurrencyLimit}
      onSave={(maxSubagentConcurrency) => saveSettings({ maxSubagentConcurrency })}
    />
  );
}

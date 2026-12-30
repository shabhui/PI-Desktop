import { useState } from "react";
import { useTranslation } from "react-i18next";
import { modelWireIdKey, type ModelBinding } from "@pi-desktop/shared";
import { Button } from "../ui";
import { IconChevronRight } from "../icons";
import { MagpieModelPickerPage } from "./MagpieModelPickerPage";
import type { ModelRow, ModelSelection } from "./ModelSelectionPanes";

export function MagpieSettingsCatalog({
  name, rows, selected, busy, setModels, bindingForRow, keepAddedModelVisible,
}: {
  name: string;
  rows: ModelRow[];
  selected: ReadonlySet<string>;
  busy: boolean;
  setModels: ModelSelection["setModels"];
  bindingForRow: (row: ModelRow) => ModelBinding;
  keepAddedModelVisible: (added: ModelBinding[]) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const apply = (next: ReadonlySet<string>) => {
    const available = new Map(rows.map(row => [modelWireIdKey(row.id), row]));
    const additions: ModelBinding[] = [];
    for (const key of next) {
      const row = available.get(key);
      if (row && !selected.has(key)) additions.push(bindingForRow(row));
    }
    keepAddedModelVisible(additions);
    setModels(current => {
      const retained = current.filter(binding => {
        const key = modelWireIdKey(binding.id);
        return !available.has(key) || !selected.has(key) || next.has(key);
      });
      const kept = new Set(retained.map(binding => modelWireIdKey(binding.id)));
      return [...retained, ...additions.filter(binding => !kept.has(modelWireIdKey(binding.id)))];
    });
    setOpen(false);
  };
  return <div className="magpie-settings-entry">
    <Button type="button" className="magpie-browse" aria-haspopup="dialog" disabled={busy} onClick={() => setOpen(true)}>
      {t("settings.magpieBrowse")} · {rows.length}<IconChevronRight size={14} aria-hidden />
    </Button>
    <span>{t("settings.magpieCatalogHint")}</span>
    {open && !busy && <MagpieModelPickerPage mode="configure" providerName={name}
      models={rows.map(row => ({
        id: row.id, name: row.displayName, alias: row.binding?.alias,
        contextWindow: row.info?.magpieContextWindow ?? row.contextWindow, apiStyle: row.info?.magpieApiStyle,
      }))}
      selectedIds={selected} onClose={() => setOpen(false)} onApply={apply} />}
  </div>;
}

import { useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatTokenCount, modelWireIdKey, modelWireIdsEqual } from "@pi-desktop/shared";
import {
  MAGPIE_PAGE_SIZE, magpieCatalogGroups, magpieCatalogPage,
  type MagpieCatalogGroup, type MagpieCatalogModel,
} from "../../lib/magpie-catalog";
import { useModalDialog } from "../../lib/use-modal-dialog";
import { IconCheck, IconChevronLeft, IconChevronRight, IconClose, IconSearch } from "../icons";
import { Button, Checkbox, Input, OverlayBackdrop, TooltipButton, portalOverlay } from "../ui";
import { API_STYLE_LABEL_KEYS } from "./provider-api-style";

type PickerProps = {
  models: readonly MagpieCatalogModel[];
  providerName: string;
  onClose: () => void;
} & ({
  mode: "chat";
  selectedId?: string;
  onPick: (id: string) => void;
} | {
  mode: "configure";
  selectedIds: ReadonlySet<string>;
  onApply: (selection: ReadonlySet<string>) => void;
});

function Pager({ page, pages, onChange }: {
  page: number; pages: number; onChange: (page: number) => void;
}) {
  const { t } = useTranslation();
  if (pages <= 1) return null;
  return <div className="magpie-pager">
    <TooltipButton type="button" className="icon-btn" ariaLabel={t("settings.magpiePrevious")}
      tooltip={t("settings.magpiePrevious")} disabled={page === 0} onClick={() => onChange(page - 1)}>
      <IconChevronLeft size={14} />
    </TooltipButton>
    <span aria-live="polite">{page + 1} / {pages}</span>
    <TooltipButton type="button" className="icon-btn" ariaLabel={t("settings.magpieNext")}
      tooltip={t("settings.magpieNext")} disabled={page + 1 >= pages} onClick={() => onChange(page + 1)}>
      <IconChevronRight size={14} />
    </TooltipButton>
  </div>;
}

function ModelLabel({ model }: { model: MagpieCatalogModel }) {
  const { t } = useTranslation();
  const label = model.alias?.trim() || model.name?.trim();
  return <span className="magpie-model-label">
    <span className="magpie-model-name selectable" title={model.id} onClick={event => {
      if (!event.detail) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)
        && event.currentTarget.contains(selection.focusNode)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}>
      {label && label !== model.id ? <strong>{label}</strong> : null}
      <span className="font-mono">{model.id}</span>
    </span>
    <span className="magpie-model-meta">
      {model.apiStyle && <span>{t(API_STYLE_LABEL_KEYS[model.apiStyle])}</span>}
      {model.contextWindow && <span>{formatTokenCount(model.contextWindow)}</span>}
    </span>
  </span>;
}

export function MagpieModelPickerPage(props: PickerProps) {
  const { t } = useTranslation();
  const title = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useModalDialog(dialog, { initialFocusRef: search, onClose: props.onClose });
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState(() => new Set<string>(props.mode === "configure" ? props.selectedIds : []));
  const groups = useMemo(() => magpieCatalogGroups(props.models, query), [props.models, query]);
  const [position, setPosition] = useState(() => {
    const selected = props.mode === "chat" ? props.selectedId : undefined;
    const initial = selected && groups.find(group => group.models.some(model => modelWireIdsEqual(model.id, selected)));
    const index = initial ? initial.models.findIndex(model => modelWireIdsEqual(model.id, selected || "")) : 0;
    return {
      key: initial ? initial.key : "",
      groupPage: initial ? Math.floor(groups.indexOf(initial) / MAGPIE_PAGE_SIZE) : 0,
      modelPage: Math.floor(index / MAGPIE_PAGE_SIZE),
    };
  });
  const groupPage = magpieCatalogPage(groups, position.groupPage);
  const current = groupPage.items.find(group => group.key === position.key) ?? groupPage.items[0];
  const modelPage = magpieCatalogPage(current?.models ?? [], position.modelPage);
  const selectedOnPage = modelPage.items.filter(model => draft.has(modelWireIdKey(model.id))).length;
  const allSelected = selectedOnPage === modelPage.items.length;
  const label = (group: MagpieCatalogGroup) => group.kind === "routes"
    ? t("settings.magpieRoutes") : group.supplier ?? t("settings.magpieOther");
  const toggle = (models: readonly MagpieCatalogModel[], checked: boolean) => {
    setDraft(previous => {
      const next = new Set(previous);
      for (const model of models) {
        const key = modelWireIdKey(model.id);
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  };

  return portalOverlay(
    <OverlayBackdrop className="overlay magpie-overlay" role="presentation" onClick={event => {
      event.stopPropagation();
      props.onClose();
    }}>
      <div className="dialog magpie-catalog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title}
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          props.onClose();
        }}>
        <div className="magpie-header">
          <h2 id={title}>{t("settings.magpieBrowse")}</h2>
          <span>{props.providerName}</span>
          <TooltipButton type="button" className="icon-btn" ariaLabel={t("common.close")}
            tooltip={t("common.close")} onClick={props.onClose}><IconClose size={16} /></TooltipButton>
        </div>
        <div className="magpie-search">
          <IconSearch size={15} aria-hidden />
          <Input ref={search} value={query} type="search" autoComplete="off"
            placeholder={t("settings.magpieSearch")} aria-label={t("settings.magpieSearch")}
            onChange={event => {
              setQuery(event.target.value);
              setPosition({ key: "", groupPage: 0, modelPage: 0 });
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const options = dialog.current?.querySelectorAll<HTMLElement>(".magpie-model-list button, .magpie-model-list input");
                if (options?.length) options[event.key === "ArrowDown" ? 0 : options.length - 1].focus();
              } else if (event.key === "Enter" && groups.length === 1 && current.models.length === 1) {
                event.preventDefault();
                const [model] = current.models;
                if (props.mode === "chat") props.onPick(model.id);
                else toggle([model], !draft.has(modelWireIdKey(model.id)));
              }
            }} />
        </div>
        {!current ? <div className="magpie-empty" role="status">{t("settings.noModelMatches")}</div> : (
          <div className="magpie-browser">
            <div className="magpie-groups" role="group" aria-label={t("settings.magpieSuppliers")}>
              <div className="magpie-group-list" key={groupPage.page}>
                {groupPage.items.map((group, index) => <div key={group.key}>
                  {group.kind !== "routes" && (!index || groupPage.items[index - 1].kind === "routes") && (
                    <h3>{t("settings.magpieSuppliers")}</h3>
                  )}
                  <Button type="button" variant="ghost" className="magpie-group" data-kind={group.kind}
                    aria-pressed={current.key === group.key} title={label(group)}
                    onClick={() => setPosition({ groupPage: groupPage.page, key: group.key, modelPage: 0 })}>
                    <span>{label(group)}</span><span>{group.models.length}</span>
                  </Button>
                </div>)}
              </div>
              <Pager {...groupPage} onChange={page => setPosition({ groupPage: page, key: "", modelPage: 0 })} />
            </div>
            <div className="magpie-results">
              <div className="magpie-result-header">
                <h3>{label(current)} · {current.models.length}</h3>
                {props.mode === "configure" && <Checkbox checked={allSelected} indeterminate={!allSelected && selectedOnPage > 0}
                  label={t(allSelected ? "settings.deselectAllVisibleModels" : "settings.selectAllVisibleModels")}
                  onChange={event => toggle(modelPage.items, event.target.checked)} />}
              </div>
              <div className="magpie-model-list" key={JSON.stringify([current.key, modelPage.page, query])}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button, input"));
                  const index = options.findIndex(option => option === event.target);
                  if (index < 0) return;
                  event.preventDefault();
                  const next = options[index + (event.key === "ArrowDown" ? 1 : -1)];
                  (next ?? search.current)?.focus();
                }}>
                {modelPage.items.map(model => {
                  if (props.mode === "configure") {
                    return <Checkbox key={model.id} className="magpie-model" checked={draft.has(modelWireIdKey(model.id))}
                      label={<ModelLabel model={model} />} onChange={event => toggle([model], event.target.checked)} />;
                  }
                  const active = modelWireIdsEqual(model.id, props.selectedId ?? "");
                  return <Button key={model.id} type="button" variant="ghost" className="magpie-model"
                    aria-pressed={active} onClick={() => props.onPick(model.id)}>
                    <ModelLabel model={model} />
                    {active && <IconCheck size={15} aria-hidden />}
                  </Button>;
                })}
              </div>
              <Pager {...modelPage} onChange={page => setPosition({ ...position, modelPage: page })} />
            </div>
          </div>
        )}
        {props.mode === "configure" && <div className="magpie-actions">
          <span>{t("settings.modelConfigurations")} · {draft.size}</span>
          <Button type="button" variant="ghost" onClick={props.onClose}>{t("common.cancel")}</Button>
          <Button type="button" variant="primary" onClick={() => props.onApply(draft)}>{t("settings.magpieApply")}</Button>
        </div>}
      </div>
    </OverlayBackdrop>,
  );
}

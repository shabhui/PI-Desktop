import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MAX_SESSION_COMPACTION_FOCUS, type SessionSummary } from "@pi-desktop/shared";
import { api } from "../../../lib/api";
import { portalToBody } from "../../../lib/portal-visibility";
import { isRemoteSession, sessionAllows } from "../../../lib/remote-session-safety";
import { useModalDialog } from "../../../lib/use-modal-dialog";
import { useAppStore } from "../../../stores/app-store";
import { IconClose, IconTarget } from "../../../components/icons";
import { Button, Field, OverlayBackdrop, Textarea, TooltipButton } from "../../../components/ui";

export function canSetCompactionFocus(session: SessionSummary): boolean {
  return !isRemoteSession(session) && session.source !== "pi-native" && !session.id.startsWith("native-pi:") &&
    sessionAllows(session, "canEditMessages") && !(typeof window !== "undefined" && window.piDesktop?.remote);
}

export function CompactionFocusDialog({ session, onClose }: {
  session: SessionSummary;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const hintId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const writing = useRef(false);
  const [original, setOriginal] = useState<string>();
  const [draft, setDraft] = useState("");
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const close = () => { if (!writing.current) onClose(); };
  useModalDialog(dialog, { onClose: close });

  useEffect(() => {
    let current = true;
    setFailed(false);
    void api.getSessionCompactionFocus(session.id).then(({ focus }) => {
      if (!current) return;
      setOriginal(focus);
      setDraft(focus);
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [session.id, attempt]);

  useEffect(() => {
    if (original !== undefined) editor.current?.focus();
  }, [original]);

  const dirty = original !== undefined && draft.trim() !== original;
  const save = async () => {
    if (!dirty || writing.current) return;
    writing.current = true;
    setSaving(true);
    setFailed(false);
    try {
      await api.setSessionCompactionFocus(session.id, draft.trim());
    } catch {
      writing.current = false;
      setFailed(true);
      setSaving(false);
      return;
    }
    onClose();
    useAppStore.getState().showToast(t("chat.compactionFocusSaved"), { sound: false });
  };

  return portalToBody(
    <OverlayBackdrop className="overlay session-rename-dialog-overlay" role="presentation"
      onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <div ref={dialog} className="dialog session-rename-dialog compaction-focus-dialog" role="dialog"
        aria-modal="true" aria-labelledby={titleId} aria-describedby={hintId}>
        <div className="session-rename-dialog-head">
          <div className="session-rename-dialog-heading">
            <h2 id={titleId} className="session-rename-dialog-title"><IconTarget size={16} aria-hidden />{t("chat.compactionFocus")}</h2>
            <p id={hintId} className="session-rename-dialog-description">{t("chat.compactionFocusHint")}</p>
          </div>
          <TooltipButton type="button" className="session-rename-dialog-close" tooltip={t("common.close")}
            ariaLabel={t("common.close")} disabled={saving} onClick={close}><IconClose size={16} /></TooltipButton>
        </div>
        <Field label={session.title || t("chat.untitledTask")}>
          <Textarea ref={editor} rows={6} aria-label={t("chat.compactionFocus")} aria-describedby={hintId}
            maxLength={MAX_SESSION_COMPACTION_FOCUS} value={draft} disabled={original === undefined || saving}
            placeholder={t("chat.compactionFocusExample")} onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void save();
              }
            }} />
        </Field>
        <div className="session-rename-dialog-meta">
          <span role={failed ? "alert" : "status"}>
            {failed ? t("chat.compactionFocusFailed") : original === undefined ? t("common.loading") : ""}
          </span>
          <span>{draft.length}/{MAX_SESSION_COMPACTION_FOCUS}</span>
        </div>
        <div className="session-rename-dialog-actions">
          <Button type="button" variant="ghost" disabled={saving} onClick={close}>{t("common.cancel")}</Button>
          {failed && original === undefined ? (
            <Button type="button" onClick={() => setAttempt(value => value + 1)}>{t("pluginPage.retry")}</Button>
          ) : (
            <Button type="button" variant="primary" disabled={!dirty || saving} onClick={() => void save()}>
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          )}
        </div>
      </div>
    </OverlayBackdrop>,
  );
}

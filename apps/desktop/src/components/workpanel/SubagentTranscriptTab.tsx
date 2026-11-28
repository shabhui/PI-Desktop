import { SubagentStopButton } from "../../features/chat/transcript/SubagentStopButton";
import { Fragment, useLayoutEffect, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../../stores/app-store";
import { useFollowScroll } from "../../hooks/use-follow-scroll";
import { useTranscriptView } from "../../hooks/use-transcript-view";
import { useTranscriptSearchFocus } from "../../hooks/use-transcript-search-focus";
import { IconArrowDown, IconBot, IconChevronDown } from "../icons";
import { Button, Textarea, TooltipButton } from "../ui";
import { DisclosureAnchorContext } from "../../lib/disclosure-anchor-context";
import { TranscriptDisclosureProvider } from "../../features/chat/transcript/disclosure";
import { buildSubagentResumePrompt, buildSubagentTranscript } from "../../lib/subagent-transcript";
import { isRemoteSession, sessionAllows } from "../../lib/remote-session-safety";
import { reviewChangeFromMessage } from "../../lib/workspace-review";
import {
  AssistantErrorMessage,
  ThinkingRow,
} from "../../features/chat/transcript/shared";
import {
  ReviewChangeCard,
} from "../ReviewChangeCard";
import { ToolRow } from "../../features/chat/transcript/ToolRow";
import { Markdown } from "../Markdown";
import { delegateModelId, delegateThinkingLevel } from "../../features/chat/transcript/model";

/**
 * The work-panel tab showing one delegation as a conversation (issue #917).
 *
 * Every `Task` call of the delegation chain opens a turn: the prompt the
 * parent sent renders as a user row, and the rows the delegate produced under
 * that call render with the main transcript's own message-list language —
 * tool rows, thinking rows, and answer bubbles alike. Follow-up `Task` calls
 * on the same delegation append further turns, so a resumed delegate reads as
 * one continuing user/assistant exchange.
 *
 * Follow-ups go through the idle parent session, which resumes the settled
 * chain with Task. The panel never starts or writes to a delegate directly.
 * Explicit cancellation and the delegate's effective model remain visible.
 */
export function SubagentTranscriptTab({ delegationId }: { delegationId: string }) {
  const sessionId = useAppStore((state) => state.activeSessionId) ?? "";
  return (
    <TranscriptDisclosureProvider key={JSON.stringify([sessionId, delegationId])}>
      <SubagentTranscriptSurface sessionId={sessionId} delegationId={delegationId} />
    </TranscriptDisclosureProvider>
  );
}

function SubagentTranscriptSurface({ sessionId, delegationId }: { sessionId: string; delegationId: string }) {
  const { t } = useTranslation();
  const transcript = useTranscriptView(sessionId);
  const { messages } = transcript;
  const isRunning = useAppStore((state) => state.runningSessions[sessionId] ?? false);
  const parentSession = useAppStore((state) => state.sessions.find((session) => session.id === sessionId));
  const sendPrompt = useAppStore((state) => state.sendPrompt);
  const showToast = useAppStore((state) => state.showToast);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const transcriptResult = useMemo(
    () => buildSubagentTranscript(messages, delegationId),
    [messages, delegationId],
  );
  const latest = transcriptResult?.turns.at(-1);
  const agentName = transcriptResult?.agentName;
  const delegateRunning = latest?.status === "running";
  const delegateSettings = useMemo(() => {
    const result = messages.find((message) => message.role === "tool" && message.toolCallId === latest?.toolCallId);
    return {
      modelId: result ? delegateModelId(result) : "",
      thinkingLevel: result ? delegateThinkingLevel(result) : undefined,
    };
  }, [messages, latest?.toolCallId]);
  // A historical window with a newer tail may not contain the actual last run.
  const canResume = Boolean(sessionId && agentName && !isRunning && !transcript.hasMoreAfter &&
    !isRemoteSession(parentSession ?? { id: sessionId }) && parentSession?.source !== "pi-native" &&
    sessionAllows(parentSession, "canPrompt") && sessionAllows(parentSession, "canUseLocalTools") && (
      latest?.status === "completed" || latest?.status === "failed" || latest?.status === "timed_out"
    ));
  const placeholder = t(canResume ? "panel.subagentContinuePlaceholder" : "panel.subagentReadOnly");

  async function submitFollowUp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canResume || !latest || !agentName || submitting || !draft.trim()) return;
    const prompt = buildSubagentResumePrompt(agentName, latest.delegationId, draft);
    setSubmitting(true);
    try {
      if (await sendPrompt(prompt, undefined, sessionId)) setDraft("");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setSubmitting(false);
    }
  }
  const {
    scrollRef,
    contentRef,
    showJump,
    handleScroll,
    jumpToLatest,
    scheduleFollowScroll,
    releaseFollow,
    disclosureAnchorNotifier,
  } = useFollowScroll();

  // Several delegation tabs can be open at once, so an explicit search hit
  // is claimed only by the tab whose own conversation contains the message;
  // the other tabs stay where the reader left them.
  const searchTarget = useMemo(() => {
    const focus = transcript.focus;
    if (!focus) return null;
    const claimed = transcriptResult?.turns.some((turn) =>
      turn.rows.some((row) => row.message.id === focus.messageId),
    );
    return claimed ? focus : null;
  }, [transcript.focus, transcriptResult]);

  useTranscriptSearchFocus({
    target: searchTarget,
    source:
      messages.find((message) => message.id === searchTarget?.messageId)?.content ?? "",
    scrollRef,
    contentRef,
    contentVersion: messages,
    onNavigate: releaseFollow,
  });

  useLayoutEffect(() => {
    if (!searchTarget) jumpToLatest();
  }, [jumpToLatest, searchTarget]);

  useLayoutEffect(() => {
    scheduleFollowScroll();
  }, [messages, scheduleFollowScroll]);

  return (
    <DisclosureAnchorContext.Provider value={disclosureAnchorNotifier}>
      <div className="subagent-transcript-tab" data-testid="subagent-transcript-tab">
        <div
          ref={scrollRef}
          data-scroll-owner="follow"
          className="subagent-transcript-scroll"
          onScroll={handleScroll}
          role="log"
          aria-live="polite"
          aria-label={t("panel.subagent")}
          tabIndex={0}
        >
          <div ref={contentRef} className="subagent-transcript-list">
            {transcriptResult ? (
              transcriptResult.turns.map((turn) => (
                <Fragment key={turn.toolCallId}>
                  <div className="message-row user">
                    <div className="message-col">
                      <div className="message-bubble">
                        <div className="message-user-text selectable">
                          {turn.task || t("panel.subagentTaskEmpty")}
                        </div>
                      </div>
                    </div>
                  </div>
                  {turn.rows.map((row) =>
                    row.kind === "tool" ? (
                      reviewChangeFromMessage(row.message) ? (
                        <ReviewChangeCard
                          key={row.message.id}
                          message={row.message}
                          asToolRow
                        />
                      ) : (
                        <ToolRow key={row.message.id} message={row.message} />
                      )
                    ) : row.kind === "thinking" ? (
                      <ThinkingRow
                        key={`thinking-${row.message.id}`}
                        message={row.message}
                        streaming={isRunning && row.message.status === "streaming"}
                      />
                    ) : (
                      <div
                        className="message-row assistant"
                        data-message-id={row.message.id}
                        key={`answer-${row.message.id}`}
                      >
                        <div className="message-col">
                          <div className="message-bubble">
                            {row.message.content ? (
                              <div className="prose-chat selectable">
                                <Markdown source={row.message.content} />
                              </div>
                            ) : null}
                            {row.message.error ? (
                              <AssistantErrorMessage message={row.message} />
                            ) : null}
                          </div>
                        </div>
                      </div>
                    ),
                  )}
                </Fragment>
              ))
            ) : (
              <div className="subagent-transcript-empty" role="status">
                {t("panel.subagentEmpty")}
              </div>
            )}
          </div>
        </div>
        {showJump ? (
          <TooltipButton
            type="button"
            className="jump-latest-btn subagent-transcript-jump"
            tooltip={t("chat.scrollToBottom")}
            ariaLabel={t("chat.scrollToBottom")}
            onClick={jumpToLatest}
          >
            <IconArrowDown size={14} />
          </TooltipButton>
        ) : null}
        <form className="subagent-transcript-composer" onSubmit={submitFollowUp}>
          <Textarea
            disabled={!canResume || submitting}
            rows={2}
            aria-label={placeholder}
            placeholder={placeholder}
            value={canResume ? draft : ""}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="subagent-transcript-composer-controls">
            <button
              type="button"
              className="icon-btn composer-model-thinking-chip subagent-transcript-model-picker"
              disabled
              aria-haspopup="listbox"
              aria-label={`${t("chat.model")}: ${delegateSettings.modelId || "—"}. ${t("chat.reasoningLevel")}: ${delegateSettings.thinkingLevel || "—"}`}
            >
              <span className="composer-model-thinking-icon" aria-hidden="true"><IconBot size={14} /></span>
              <span className="composer-model-thinking-model">{delegateSettings.modelId || "—"}</span>
              <span className="composer-model-thinking-level">{delegateSettings.thinkingLevel || "—"}</span>
              <IconChevronDown size={12} aria-hidden="true" className="composer-model-thinking-chevron" />
            </button>
            {delegateRunning ? (
              <SubagentStopButton delegationId={latest?.delegationId ?? delegationId} running compact />
            ) : null}
            {canResume ? (
              <Button type="submit" variant="secondary" size="sm" disabled={submitting || !draft.trim()}>
                {t("chat.send")}
              </Button>
            ) : null}
          </div>
        </form>
      </div>
    </DisclosureAnchorContext.Provider>
  );
}

import { Fragment, useLayoutEffect, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { SubagentLiveSummary } from "@pi-desktop/shared";
import { AssistantTurnBody } from "../../features/chat/transcript/AssistantTurnBody";
import { CollapsibleUserText } from "../../features/chat/transcript/CollapsibleUserText";
import { SubagentStopButton } from "../../features/chat/transcript/SubagentStopButton";
import { TranscriptDisclosureProvider } from "../../features/chat/transcript/disclosure";
import { delegateModelId, delegateThinkingLevel } from "../../features/chat/transcript/model";
import { useFollowScroll } from "../../hooks/use-follow-scroll";
import { useTranscriptSearchFocus } from "../../hooks/use-transcript-search-focus";
import { useTranscriptView } from "../../hooks/use-transcript-view";
import { DisclosureAnchorContext } from "../../lib/disclosure-anchor-context";
import { isRemoteSession, sessionAllows } from "../../lib/remote-session-safety";
import { delegationIdForMessage } from "../../lib/subagent-panel";
import { liveSubagentOutcome } from "../../lib/subagent-live";
import {
  collectDelegationResults, collectDelegationStatuses, delegationIsCreating, subagentOutcome,
  type DelegationResult, type SubagentOutcome,
} from "../../lib/subagent-topology";
import { getAssistantTurnSummary } from "../../lib/transcript-summary";
import { buildSubagentResumePrompt, buildSubagentTranscript } from "../../lib/subagent-transcript";
import { TranscriptSearchContext } from "../../lib/transcript-search-context";
import { SlotSessionProvider } from "../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../stores/app-store";
import { useLiveSubagentIndex } from "../../features/chat/subagents/live-subagents-store";
import { IconArrowDown } from "../icons";
import { Button, Textarea, TooltipButton } from "../ui";

/** Follow-ups resume a settled chain through its idle parent, not a second runtime. */
export function SubagentTranscriptTab({ delegationId }: { delegationId: string }) {
  const sessionId = useAppStore((state) => state.activeSessionId);
  if (!sessionId) return null;
  return (
    <SlotSessionProvider sessionId={sessionId}>
      <TranscriptDisclosureProvider key={JSON.stringify([sessionId, delegationId])} sessionId={sessionId} delegationId={delegationId}>
        <SubagentTranscriptSurface sessionId={sessionId} delegationId={delegationId} />
      </TranscriptDisclosureProvider>
    </SlotSessionProvider>
  );
}

function SubagentTranscriptSurface({ sessionId, delegationId }: { sessionId: string; delegationId: string }) {
  const { t } = useTranslation();
  const transcript = useTranscriptView(sessionId);
  const { messages, focus } = transcript;
  const parentRunning = useAppStore((state) => state.runningSessions[sessionId] ?? false);
  const parentSession = useAppStore((state) => state.sessions.find((session) => session.id === sessionId));
  const sendPrompt = useAppStore((state) => state.sendPrompt);
  const showToast = useAppStore((state) => state.showToast);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const liveSubagents = useLiveSubagentIndex(sessionId);
  const transcriptResult = useMemo(
    () => buildSubagentTranscript(messages, delegationId),
    [messages, delegationId],
  );
  const latestTurn = transcriptResult?.turns.at(-1);
  const latest = latestTurn?.call;
  const latestDelegationId = latest ? delegationIdForMessage(latest) : delegationId;
  const liveMatch = liveSubagents.get(latestDelegationId);
  const tools = useMemo(() => messages
    .filter((message) => message.role === "tool" && !message.parentToolCallId)
    .map((message) => ({ kind: "tool" as const, message })), [messages]);
  const results = useMemo(() => collectDelegationResults(tools), [tools]);
  const statuses = useMemo(() => collectDelegationStatuses(tools, {
    turnLive: parentRunning, liveSubagents,
  }), [tools, parentRunning, liveSubagents]);
  const latestOutcome = latest ? subagentOutcome(latest, statuses)
    : statuses.get(delegationId) ?? (liveMatch && liveSubagentOutcome(liveMatch));
  const running = latestOutcome === "running" && (Boolean(liveMatch) || Boolean(latest && parentRunning));
  const stopId = running && (!latest || !delegationIsCreating(latest)) ? latestDelegationId : undefined;
  const agentName = transcriptResult?.agentName ?? liveMatch?.agentName;
  const liveRunning = liveMatch?.status === "running";
  const modelId = latest ? delegateModelId(latest) : "";
  const thinkingLevel = latest ? delegateThinkingLevel(latest) : undefined;
  const modelDetails = [
    modelId && `${t("chat.model")}: ${modelId}`,
    thinkingLevel && `${t("chat.reasoningLevel")}: ${thinkingLevel}`,
  ].filter(Boolean).join(" · ");
  // A historical page may not contain the actual last run of this chain.
  const canResume = Boolean(sessionId && agentName && !parentRunning && !transcript.hasMoreAfter &&
    !isRemoteSession(parentSession ?? { id: sessionId }) && parentSession?.source !== "pi-native" &&
    sessionAllows(parentSession, "canPrompt") && sessionAllows(parentSession, "canUseLocalTools") && (
      latestTurn?.status === "completed" || latestTurn?.status === "failed" || latestTurn?.status === "timed_out"
    ));
  const placeholder = t(canResume ? "panel.subagentContinuePlaceholder" : "panel.subagentReadOnly");

  async function submitFollowUp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canResume || !latestTurn || !agentName || submitting || !draft.trim()) return;
    const prompt = buildSubagentResumePrompt(agentName, latestTurn.delegationId, draft);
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
    scrollRef, contentRef, showJump, handleScroll, jumpToLatest, scheduleFollowScroll,
    releaseFollow, disclosureAnchorNotifier,
  } = useFollowScroll();

  const searchMessage = useMemo(() => focus && transcriptResult?.turns
    .flatMap((turn) => turn.messages)
    .find((message) => message.id === focus.messageId), [focus, transcriptResult]);
  const searchTarget = searchMessage ? focus : null;
  useTranscriptSearchFocus({
    target: searchTarget, source: searchMessage?.content ?? "", scrollRef, contentRef,
    contentVersion: transcriptResult, onNavigate: releaseFollow,
  });
  useLayoutEffect(() => {
    if (!searchTarget) jumpToLatest();
  }, [jumpToLatest, searchTarget]);
  useLayoutEffect(() => {
    scheduleFollowScroll();
  }, [transcriptResult, liveSubagents, scheduleFollowScroll]);

  return (
    <TranscriptSearchContext.Provider value={searchTarget}>
      <DisclosureAnchorContext.Provider value={disclosureAnchorNotifier}>
        <div className="subagent-transcript-tab" data-testid="subagent-transcript-tab">
          <div ref={scrollRef} data-scroll-owner="follow" className="subagent-transcript-scroll"
            onScroll={handleScroll} role="log" aria-live="polite" aria-label={t("panel.subagent")} tabIndex={0}>
            <div ref={contentRef} className="subagent-transcript-list">
              {transcriptResult ? transcriptResult.turns.map(({ call, task, reply }) => {
                const id = delegationIdForMessage(call);
                const outcome = subagentOutcome(call, statuses);
                const live = liveSubagents.get(id);
                const result = results.get(id);
                const report = result?.report ?? live?.report;
                const inReply = Boolean(report && getAssistantTurnSummary(reply).responses.some(
                  ({ message }) => message.content.trim() === report.trim(),
                ));
                return <Fragment key={reply.id}>
                  <div className="message-row user">
                    <div className="message-col"><div className="message-bubble">
                      <CollapsibleUserText messageId={call.id} dir="auto">
                        {task || t("panel.subagentTaskEmpty")}
                      </CollapsibleUserText>
                    </div></div>
                  </div>
                  {inReply && (result?.reportKind ?? live?.reportKind) === "partial" ? (
                    <strong className="subagent-partial-label">{t("chat.subagentPartialOutput")}</strong>
                  ) : null}
                  {reply.parts.length > 0 ? (
                    <div className="message-row assistant assistant-turn" role="article" aria-label={t("chat.assistantMessage")}>
                      <div className="message-col">
                        <AssistantTurnBody
                          entry={reply}
                          isActive={call === latest && running}
                          outcome={outcome}
                        />
                      </div>
                    </div>
                  ) : null}
                  <SubagentResult outcome={outcome} live={live} result={result} inReply={inReply} />
                </Fragment>;
              }) : latestOutcome && (results.has(delegationId) || liveMatch?.issue || liveMatch?.error || liveMatch?.report) ? (
                <SubagentResult outcome={latestOutcome} live={liveMatch} result={results.get(delegationId)} />
              ) : (
                <div className="subagent-transcript-empty" role="status">{t("panel.subagentEmpty")}</div>
              )}
            </div>
          </div>
          {showJump ? (
            <TooltipButton type="button" className="jump-latest-btn subagent-transcript-jump"
              tooltip={t("chat.scrollToBottom")} ariaLabel={t("chat.scrollToBottom")} onClick={jumpToLatest}>
              <IconArrowDown size={14} />
            </TooltipButton>
          ) : null}
          <form className="subagent-transcript-composer" onSubmit={submitFollowUp}>
            <Textarea disabled={!canResume || submitting} rows={2} aria-label={placeholder}
              placeholder={placeholder} value={canResume ? draft : ""} onChange={(event) => setDraft(event.target.value)} />
            <div className="subagent-transcript-composer-controls">
              {modelDetails ? <span className="subagent-composer-model" title={modelDetails}>
                {modelId ? <span className="composer-model-thinking-model">{modelId}</span> : null}
                {thinkingLevel ? <span className="composer-model-thinking-level">{thinkingLevel}</span> : null}
              </span> : null}
              {stopId ? <SubagentStopButton delegationId={stopId} name={agentName} running compact /> : null}
              <SubagentStopButton running={(parentRunning || liveRunning) && messages.some((message) =>
                message.toolName === "Task" && subagentOutcome(message, statuses) === "running"
              )} />
              {canResume ? <Button type="submit" variant="secondary" size="sm" disabled={submitting || !draft.trim()}>
                {t("chat.send")}
              </Button> : null}
            </div>
          </form>
        </div>
      </DisclosureAnchorContext.Provider>
    </TranscriptSearchContext.Provider>
  );
}

/** Terminal details are independent of child rows, including in a partial history window. */
function SubagentResult({ outcome, live, result, inReply }: {
  outcome: SubagentOutcome;
  live?: SubagentLiveSummary;
  result?: DelegationResult;
  inReply?: boolean;
}) {
  const { t } = useTranslation();
  const issue = live?.issue === "outcome_unconfirmed" && outcome !== "unconfirmed" ? undefined : live?.issue;
  const failed = outcome === "failed" || outcome === "timed_out" || outcome === "denied";
  const hasReason = failed || outcome === "aborted" || outcome === "stopped";
  const code = hasReason && (result?.code || live?.errorCode);
  const message = hasReason && (result?.message || live?.error);
  const report = !inReply && (result?.report ?? live?.report);
  const kind = result?.reportKind ?? live?.reportKind;
  if (!failed && !code && !message && !issue && !report) return null;
  return (
    <div className="subagent-result" data-status={outcome}>
      <div>
        <strong>{t(`chat.subagentStatus.${outcome}`)}</strong>
        {message ? <span dir="auto"> · {message}</span> : null}
        {code ? <> <code>{code}</code></> : null}
      </div>
      {issue ? <div>
        {t(`chat.subagentIssue.${issue}`)}
        {live?.deliveryErrorCode ? <> <code>{live.deliveryErrorCode}</code></> : null}
      </div> : null}
      {report && report !== message ? (
        <div>
          {kind === "partial" ? <strong>{t("chat.subagentPartialOutput")}</strong> : null}
          {kind === "diagnostic" ? <strong>{t("chat.subagentDiagnostic")}</strong> : null}
          <div dir="auto" className="subagent-result-body">{report}</div>
        </div>
      ) : null}
    </div>
  );
}

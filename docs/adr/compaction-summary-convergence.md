# ADR: Bounded, converging compaction summaries

- Status: Accepted
- Date: 2026-12-23
- Amends: [ADR 0282](0282-compaction-summary-retry-and-sizing.md) (the summary
  output allowance), ADR 0302 (chunk reserve)
- Related: issue #3099 ·
  [03-runtime/02-agent-runtime §5.1](../spec/03-runtime/02-agent-runtime.md) ·
  E2E-CONTEXT-compaction-convergence

## Context

On long, tool-heavy sessions each checkpoint summary was longer than the one
before it. The update prompt told the model to preserve everything in the
previous summary, the previous summary came back with its host-written file
appendix and Expert reminder, and the file lists themselves were carried
forward and appended again. The summary request inherited the request's output
reserve (53,000 tokens on a 265K window), so nothing pushed back. The context
left after compaction rose every generation, the next compaction came sooner,
and each one took longer — up to seven minutes. A reply cut at the output limit
was also stored as a summary whenever it carried any text, and a checkpoint was
only rejected when it stayed above the hard limit.

## Decision

1. **Rewrite, do not accrete.** Every summary is a handoff rewritten from
   scratch. The previous summary is reference material; newer messages win;
   stale plans, answered questions, resolved blockers, and intermediate
   attempts are dropped. The prompt states a target length. The runtime passes
   only the previous summary's model-written body back: the trailing file
   appendix and Expert reminder are stripped and appended afresh by the host;
   the same markers quoted inside the body are kept.
2. **One budget per logical compaction**, shared by every request, every
   intermediate running summary, and the final summary: `summaryCap =
   min(legacyOutput, clamp(5% of hardLimit, 2,048, 8,192))`; `fileCap =
   min(1,024, 12.5% of summaryCap)`; `bodyCap = summaryCap − appendix`;
   target `min(4,096, 60% of bodyCap)`. Automatic thinking requests at most
   `low`. A separate summary preference may request `off` or a supported
   reasoning level without changing the session setting. From `minimal` through
   `max` the reserves are 2,048, 4,096, 8,192, 16,384, 24,576 and 32,768 tokens.
   Where reasoning shares the output ceiling, add its reserve above `bodyCap`;
   Anthropic and Bedrock add their own thinking budget. When the model's output
   limit cannot hold both, shrink the body and step down through supported
   levels to off rather than leave less than 1,024 tokens for the body; a
   correction for an empty or cut-off reply is asked without reasoning. An
   active Expert reminder counts against the cap. Sizes use the CJK-aware
   estimator.
3. **Host-side acceptance.** A reply that is empty, cut at the output limit, or
   larger than `bodyCap` is rejected. One logical compaction may ask once more,
   shorter; a cancelled request is never retried.
4. **Bounded file appendix.** Paths are admitted whole in priority order —
   modified by the compacted range, modified earlier, read. Checkpoint details
   keep the complete lists.
5. **Admission before persistence.** With the same estimator, model, tool
   declarations, system messages, and reasoning replay as the context before,
   a checkpoint must leave the context smaller, below the hard limit, and — for
   threshold-triggered compaction only — below the automatic threshold. Overflow recovery takes
   the provider's verdict over the estimate of the context before. If the only
   failure is the optional Codex user-message tail, it is shrunk (newest message
   always kept whole) without regenerating the summary. Nothing is persisted and
   the boundary does not move on any failure. A plugin strategy's model
   context is its own projection, not the checkpoint, so its checkpoint is held
   to the hard limit only.
6. **Desktop checkpoint paths.** Chunked summaries share the budget and never
   commit a partial chain; delegate compaction uses the same budget and
   correction; a plugin strategy's new summary follows the previous body under
   `summaryCap`, the oldest previous paragraphs dropped first, and only a new
   summary that alone exceeds the cap is rejected with its staged state; native-pi
   sessions share the rewrite prompts, not Desktop checkpoint admission. The SDK
   owns native session persistence, retry and compaction settings.
7. **Circuit breakers, not per-turn limits.** A long turn may compact as often
   as it needs. Automatic compaction pauses when three consecutive checkpoints
   each followed the previous one within three model rounds (rapid refill; the
   streak is stored in checkpoint details and the rounds are read from the
   transcript, so it survives restart) — the first automatic compaction after a
   new user prompt is still allowed — or after three consecutive automatic
   failures on one model binding (kept for the runtime's lifetime; reset by a
   manual compaction or a different model). Manual `/compact` is never blocked.
8. **Conversation-specific priorities.** The local Desktop Host owns an optional
   2,000 UTF-16 unit preference, not a global prompt, a turn or an extension
   setting. Read it once at the start of each built-in summary, including on a
   warm runtime. Budget the escaped text alongside the model's one-shot focus.
   Both are relevance data; prefer the user's priorities, but never change the
   eligible range, required format, tool policy or summary limits. Keep the same
   priorities across split-turn parts, chunks and corrections. Do not inject
   them into ordinary prompts, delegate contexts, native sessions or third-party
   strategy projections. Failure to read the preference leaves the old checkpoint
   intact instead of silently requesting a summary with different priorities.

## Consequences

- Summaries stop growing; the post-compaction baseline stays flat and the
  summary request costs a bounded, small output allowance.
- A provider that cannot write a complete summary within the cap now fails the
  compaction (after one correction) instead of storing a truncated one.
- Sessions with an unusually large system prompt or tool set may fail
  admission where a non-shrinking checkpoint used to be stored; the failure is
  explicit and the existing checkpoint stays in effect.
- Checkpoint details remain optional and additive. Missing `rapidRefillStreak`
  means zero; `retainedTailShrunk` and `previousSummaryTrimmed` default to false.
  `fileAppendixOffset` and `expertReminderOffset` are UTF-16 offsets recorded
  only for host-appended sections. Without a valid boundary, retain ambiguous
  text. Prepare the body once, before sizing, chunking or plugin concatenation.

## Alternatives

- Truncate the summary text to the cap: rejected, it cuts sections mid-way and
  silently drops the newest state, which sits last.
- Limit compactions per turn: rejected, long tool-heavy turns legitimately
  compact several times.

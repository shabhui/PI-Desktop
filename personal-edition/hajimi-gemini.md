# Hajimi Gemini synchronous compatibility

Use this explicit API format for a Gemini-compatible relay that returns complete
Chat Completions JSON more reliably than streamed tool-call fragments.

## Select the format

1. Open provider settings and add a custom service, or edit the intended
   custom-service row.
2. Set its base URL and API key as usual.
3. In the API-format menu, select **Hajimi Gemini (synchronous compatibility)**
   (`哈机密 Gemini（同步兼容）` in Simplified Chinese).
4. Discover or add the intended models and save. Reopening the provider keeps the
   selected format. Switching back requires an explicit menu choice.

The persisted value is `hajimi_gemini`. Model-config imports also accept the
explicit `hajimi-gemini` alias. Discovery, copying, and portable configuration sync
preserve the selection; a hostname or model name does not enable it automatically.
Existing providers keep their current formats and settings.

## What changes

Generation sends `stream: false` and waits for the complete JSON response before
showing text or dispatching tools. This can make the first visible response later
than ordinary streaming. Unknown tool names, duplicate identities, malformed JSON,
non-object arguments, and arguments that fail the actual wire schema reject the
whole response before any sibling tool executes. Structural validation does not
coerce values or fill defaults; `format` remains an annotation, like the reference.
Normal runtime tool validation and permissions still apply.

The wire envelope has stable field ordering, with named tools sorted before
messages and schema object keys sorted recursively. Array order, literal schema
data, conversation order/text, and SinceStartup content are retained. Existing
system/developer role folding remains unchanged; no dynamic head is relocated.

An explicit session supplies a hashed upstream `user`, scoped to the selected
account, API, sanitized endpoint, model, and session. It excludes credentials,
endpoint query/fragment, and prompt text. Without a session it is not generated;
`cacheRetention: none` does not remove the sticky `user`. Authentication, selected
account routing, caller headers/hooks, and cancellation retain their existing paths.

Usage is upstream evidence only. Measured cache aliases include nested
`cached_tokens`, `prompt_cache_hit_tokens`, `cached_tokens`, and `num_cached_tokens`;
the first positive value wins over an earlier zero. Invalid counts fail rather
than being clamped. Prompt/output totals remain inclusive of measured cache writes
and reasoning; the SDK keeps its selected-model cost rules. Missing cache evidence
is never estimated, and historical cache loss is not repaired.

## Exact signed continuation and limits

The same adapter can restore the original upstream argument string, including
whitespace and escapes, for validated signed calls in unchanged same-session
history. IDs and Google signatures are not rewritten. The adapter-local LRU is
limited to 512 calls and 2 MiB of raw strings plus hashed lookup keys; evidence is
scoped to account/model/session, message timestamp, call ID/name/signature, and
parsed arguments. Ambiguous IDs or edited/stale evidence are not substituted, and
a caller's argument-string replacement remains authoritative.

Eviction, missing evidence, absent/changed session, adapter/runtime rebuild, or
process restart falls back to ordinary SDK JSON serialization. This is not a new
persisted contract. Existing persisted IDs/signatures remain available after a
history rebuild; there is no process-restart raw-string preservation guarantee.

## Reference and license

Reference-only adaptation: [alanbulan/magpie-casa-gemini-compat](https://github.com/alanbulan/magpie-casa-gemini-compat)
at commit `f23606053e5ff57348e4f6556e9aadd5757f039f`, MIT, copyright 2026 alanbulan.
The full original license is retained at
[`third-party/magpie-casa-gemini-compat.LICENSE`](third-party/magpie-casa-gemini-compat.LICENSE).

| Pinned reference | Local adaptation |
| --- | --- |
| `lib/usage.mjs` measured Chat usage | `hajimi-gemini-usage.ts` |
| `lib/util.mjs` canonical object ordering and `lib/prefix.mjs` final body/schema ordering | `hajimi-gemini-json.ts`, `hajimi-gemini-wire.ts` |
| `lib/prefix.mjs` fingerprint/final body | `hajimi-gemini-identity.ts`, explicit selected-account binding |
| `lib/prefix.mjs` `validateCalls` (`validateFormats: false`) | `hajimi-gemini-schema.ts`, atomic completion validation |
| `lib/util.mjs` `argumentsString`, `lib/adapters.mjs` `toChatMessage` | `hajimi-gemini-replay.ts`, bounded signed continuation |

The reference server/plugin is not executed. No estimators, billing calibration,
protocol/model fallback, provider-profile readers, or Responses changes are added.
Local fake-fetch and ephemeral-loopback fixtures verify the adapter and Agent tool
loop; live-upstream usage shapes and cache hits remain unverified. Final build and
installer license-resource wiring are separate coordinator-owned release gates.
See [DELIVERY.md](../DELIVERY.md) for accepted package evidence.

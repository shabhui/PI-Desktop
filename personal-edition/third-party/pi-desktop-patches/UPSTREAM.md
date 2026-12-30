# Upstream Responses tool-call patch

Source: https://github.com/leminhnhutphpwp/pi-desktop-patches

Pinned commit: `cb158b6df71a6b1164b3e3a99b04e05bf45c62f7`.

- `fix-split-toolcalls.py`: unmodified `split-toolcall-fix/fix-split-toolcalls.py` (v2).
- `e2e.mjs`: unmodified `split-toolcall-fix/test/e2e.mjs`.
- `LICENSE`: unmodified upstream MIT license.

The personal Windows `afterPack` hook runs the original Python script against
only the newly staged application. The generated `.js.orig` backup is retained.
Python is a build-time dependency, not a runtime dependency. Set
`PI_DESKTOP_PATCH_PYTHON` if the build host needs an explicit Python executable.

Use **OpenAI Responses** in provider settings. This patch does not repair
Chat Completions, Anthropic, Google Generative AI, or the separate synchronous
Hajimi Gemini profile. It does not change provider settings, credentials, or
cache accounting. No automatic provider switch is performed.

The upstream implementation splits concatenated complete JSON objects and merges
an adjacent empty named call with a populated `tool`/unnamed call. Normal calls
and unrelated malformed arguments remain unchanged. Derived `_partN` IDs follow
the upstream algorithm; strict relays may reject them on a later request. The
streaming UI may briefly show the original fragments before finalization. A
literal tool named `tool` is subject to the upstream merge heuristic.

Local parser/continuation checks do not establish live-relay acceptance. To
inspect or revert a closed, non-running installation, use the original script:

```powershell
python fix-split-toolcalls.py --check --dir 'C:\path\to\PI-Desktop'
python fix-split-toolcalls.py --revert --dir 'C:\path\to\PI-Desktop'
```

The packaging workflow never runs these commands against the user's installation.

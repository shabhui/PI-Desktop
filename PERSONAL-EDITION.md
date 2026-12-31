# PI-Desktop 0.26.0-beta.1 — Personal edition, Hotfix 2 (Windows x64)

This unofficial build is based on [PI-Desktop at ba146ffe2](https://github.com/vastsa/PI-Desktop/commit/ba146ffe25c20c99480d543b361f830b6eb3f6a8).
It includes the upstream queue and compaction fixes, updated model data,
shared session catalog and remote client updates. Local pause/resume,
TaskWait, explicit delegate authorization, configurable concurrency and
Magpie routing remain available.

The [Windows x64 installer](https://github.com/shabhui/PI-Desktop/releases/tag/personal-v0.26.0-beta.1-20261213-hotfix.2)
is unsigned. Close PI-Desktop and back up its data before upgrading. This
build shares the upstream application ID, data location and update feed;
installing an official update can replace the personal features. It does
not load a machine-specific proxy bootstrap. See the [build instructions](personal-edition/README.md)
to reproduce the installer from source.

## Hotfix 2

Use the installer ending in `-hotfix.2-x64.exe`. The app still displays
`0.26.0-beta.1` and uses the same profile as the previous personal build.

- Click a short image name in an existing or new reply to open the file
  referenced by a local link elsewhere in that turn. Matching attachments
  and successful file tools still work. No file picker is required.
- Deep files in large non-Git projects can resolve even if the quick search
  timed out. The first lookup may take a few seconds. Ambiguous names are
  not guessed, and file access rules still apply.
- As in Hotfix 1, a report already read by TaskWait no longer leaves the conversation
  processing indefinitely. Stop rechecks a background-only wait. If work
  really is pending, use **Stop all** to cancel it and suppress delivery.

## Using the new controls

- **Conversation → Compaction focus**: right-click a Desktop conversation in
  the sidebar, or open its context-usage inspector. Save up to 2,000 UTF-16
  units describing decisions, constraints or work to keep. The preference
  applies to future built-in AI summaries, including automatic ones. It is
  not a verbatim backup, is not sent as a chat instruction and is not copied
  into branches. Save a blank value to clear it.
- **Model menu → Magpie**: choose a supplier or **Routing groups**. With one
  source, use **Browse Magpie models**. Search by full ID or alias. The chat
  and scheduled-task pickers list only configured, available chat models.
  To change the list, edit the Magpie service in **Settings → Models**, use
  **Fetch list** if necessary, then **Browse Magpie models → Apply selection**
  and save the service. Cancel leaves the current selection unchanged.
- **Settings → Conversation → Context management**: choose a compaction
  thinking level independently of chat. Auto requests at most `low`. The
  selected model and summary budget can limit the effective level.
- **Settings → Agent behavior**: set the model idle timeout to 30–3,600
  seconds (default 180), or 0 to disable it. New events reset the timer.
  A completed but empty reply to a user prompt retries in the same turn
  until output or Stop. Retries can consume additional provider quota.
- **Scheduled tasks**: select **Reuse one conversation**, choose a **Target
  session** and enable **Run when this conversation stops**. Choose
  **Manual** to run only on idle transitions and explicit requests. Other
  schedules keep their clock. Scheduled runs cannot retrigger this hook.

Image pastes are batched, previews load on demand and large history actions
use bounded pages. A branch opens before its full-text index necessarily
finishes; older search hits may appear later. A stopped unanswered prompt
returns to the composer without reloading the full transcript. Chat links and
inline image previews accept local file URLs and mixed Windows separators;
the existing preview access rules still apply.

Magpie applies each model's reported context window before
the configured percentage, including for delegates. Pinned accounts keep
separate status while sharing the same key's concurrency limit.

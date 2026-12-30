import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import type { UiMessage } from "@pi-desktop/shared";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNo2PDgPwAG1AMQ/5r/oAAAAABJRU5ErkJggg==";
const stamp = "2026-11-01T00:00:00Z";
const sessionId = "image-demand-session";
const count = 48;
function check(value: unknown, label: string): asserts value { if (!value) throw new Error(label); }
async function until(test: () => boolean, label: string) {
  const end = performance.now() + 6000;
  while (!test()) { check(performance.now() < end, label); await frame(); }
}

declare global { var transcriptImageDemandProbe: () => Promise<unknown>; }
globalThis.transcriptImageDemandProbe = async () => {
  const initial = useAppStore.getState();
  const realRead = api.fsReadImageDataUrl;
  const realResolve = api.fsResolveRef;
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const root = createRoot(host);
  const reads: string[] = [];
  const owners: (string | undefined)[] = [];
  const opened: string[] = [];
  const resolved: { ref: string; owner: string | undefined }[] = [];
  api.fsResolveRef = async (ref, owner) => {
    resolved.push({ ref, owner });
    return { match: { root: "scratch", absolutePath: `C:/synthetic/${ref}`, relativePath: ref } };
  };
  const focusEvents: string[] = [];
  host.addEventListener("focusin", event => focusEvents.push((event.target as HTMLElement).textContent ?? ""));
  api.fsReadImageDataUrl = async (ref, _mime, owner) => {
    reads.push(ref); owners.push(owner);
    return { kind: "image", mimeType: "image/png", dataUrl: pixel, path: ref, size: 70 };
  };
  const attachments = Array.from({ length: count }, (_, n) => ({ kind: "image" as const, name: `image-${n}.png`,
    ref: `attachments/${n.toString(16).padStart(64, "0")}`, mimeType: "image/png" }));
  const messages: UiMessage[] = Array.from({ length: 300 }, (_, n) => ({ id: `image-turn-${n}`,
    role: n % 2 ? "assistant" : "user", content: `Saved turn ${n}`, status: "complete", createdAt: stamp }));
  messages.push({ id: "image-collection", role: "user", content: "Inspect these images", attachments,
    status: "complete", createdAt: stamp });
  const chips = () => [...host.querySelectorAll<HTMLButtonElement>(".message-attachment-image-chip button")];
  const preview = () => document.querySelector<HTMLImageElement>(".image-hover-card img");
  try {
    useAppStore.setState({ sessions: [{ id: sessionId, title: "Image collection", mode: "agent", permissionMode: "ask",
      thinkingLevel: "off", createdAt: stamp, updatedAt: stamp, messageCount: messages.length }], activeSessionId: sessionId,
      messages, isRunning: false, sessionHistory: {}, transcriptViews: {}, runningSessions: {},
      openFileInWorkPanel: path => { opened.push(path); } });
    const started = performance.now();
    flushSync(() => root.render(<I18nextProvider i18n={i18n}>
      <ChatTranscript sessionId={sessionId} messages={messages} isRunning={false} />
    </I18nextProvider>));
    await until(() => chips().length === count && !host.querySelector('[data-transcript-settling="true"]'), "cold image history did not appear");
    await frame(); await frame();
    const openMs = Math.round(performance.now() - started);
    const coldReads = reads.length;
    check(coldReads === 0, `Opening ${messages.length} messages with ${count} image chips started ${coldReads} image reads (${openMs} ms)`);
    const target = chips()[17];
    check(target.textContent?.includes(attachments[17].name), "missing filename before preview");
    target.focus();
    await until(() => preview()?.naturalWidth === 1, "keyboard preview did not decode");
    target.blur();
    await until(() => !preview(), "blur did not dismiss preview");
    target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    await until(() => preview()?.naturalWidth === 1, "pointer preview did not decode");
    check(reads.length === 1 && reads[0] === attachments[17].ref && owners[0] === sessionId, "preview did not reuse the selected session's image");
    target.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: host }));
    await until(() => !preview(), "pointer exit did not dismiss preview");
    target.focus();
    await until(() => preview()?.naturalWidth === 1, "repeated focus did not restore preview");
    host.dispatchEvent(new Event("scroll"));
    await until(() => !preview(), "scroll did not dismiss preview");
    target.click();
    await until(() => opened.length === 1, "attachment click did not open the file viewer");
    check(resolved.length === 1 && resolved[0].ref === attachments[17].ref && resolved[0].owner === sessionId,
      "file resolution used the wrong attachment or owner");
    check(opened[0] === `C:/synthetic/${attachments[17].ref}`, "file viewer opened the wrong image");
    check(reads.length === 1, "repeat preview or file opening reread the image");
    return { ok: true, messages: messages.length, count, coldReads, openMs, readsAfterFocusAndHover: reads.length,
      dismissal: "blur, pointer exit, scroll", fileOpened: true };
  } catch (error) { return { ok: false, error: String(error), reads: reads.length,
    focused: document.activeElement?.textContent, focusEvents, hasFocus: document.hasFocus(),
    preview: preview() ? { src: preview()?.src, complete: preview()?.complete, width: preview()?.naturalWidth } : null }; }
  finally { flushSync(() => root.unmount()); api.fsReadImageDataUrl = realRead; api.fsResolveRef = realResolve;
    useAppStore.setState(initial, true); host.remove(); }
};

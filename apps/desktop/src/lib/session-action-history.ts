import type { SessionDetail } from "@pi-desktop/shared";

type Page = SessionDetail & { messageRevision?: string };
type Request = { id: string; messageLimit: number; messageBefore?: number; messageRevision: string | null };

export async function readSessionActionHistory(
  id: string,
  read: (request: Request) => Promise<{ session: Page | null }>,
): Promise<{ session: SessionDetail | null }> {
  const pages: Page[] = [];
  let messageLimit = 64;
  let messageBefore: number | undefined;
  let revision: string | null = null;
  for (;;) {
    let page: Page | null;
    try {
      ({ session: page } = await read({
        id, messageLimit, messageRevision: revision,
        ...(messageBefore === undefined ? {} : { messageBefore }),
      }));
    } catch (error) {
      const failure = error as { code?: string; errorCode?: string } | null;
      if ((failure?.errorCode ?? failure?.code) !== "LIMIT_EXCEEDED" || messageLimit === 1) throw error;
      messageLimit = Math.floor(messageLimit / 2);
      continue;
    }
    if (!page && !pages.length) return { session: null };
    if (!page || page.id !== id || !Array.isArray(page.messages)) throw new Error("Session history unavailable");
    const { messageStart: start, messageEnd: end, messageRevision } = page;
    if (typeof messageRevision !== "string" || !messageRevision || (revision !== null && messageRevision !== revision) ||
        typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 ||
        typeof end !== "number" || !Number.isSafeInteger(end) || end < start || end - start > messageLimit ||
        (messageBefore !== undefined && end !== messageBefore) || (end > 0 && start === end) ||
        page.hasMoreBefore !== (start > 0) || page.messages.length > end - start) {
      throw new Error("Invalid or changed session history window");
    }
    pages.push(page);
    if (start === 0) break;
    revision = messageRevision;
    messageBefore = start;
  }

  const { messageStart, messageEnd, messageRevision, hasMoreBefore, hasMoreAfter, ...tail } = pages[0];
  const messages = new Map<string, SessionDetail["messages"][number]>();
  const compactions = new Map<string, NonNullable<SessionDetail["compactions"]>[number]>();
  const plans = new Map<string, NonNullable<SessionDetail["planHistory"]>[number]>();
  for (const page of pages.reverse()) {
    for (const message of page.messages) messages.set(message.id, message);
    for (const record of page.compactions ?? []) compactions.set(record.id, record);
    for (const entry of page.planHistory ?? []) plans.set(entry.proposal.id, entry);
  }
  return { session: {
    ...tail,
    messages: [...messages.values()],
    ...(compactions.size ? { compactions: [...compactions.values()] } : {}),
    ...(plans.size ? { planHistory: [...plans.values()] } : {}),
  } };
}

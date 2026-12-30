import { ErrorCodes, TOOL_QUEUE_WAIT_MS } from "@pi-desktop/shared";

// Match the Host execution window. Keep the transport and control lanes free
// even when a provider issues an entire 128-call batch at once.
const FILE_WINDOW = 16;
const SEARCH_WINDOW = 4;
const MAX_WAITING = 512;
const MAX_WAITING_BYTES = 32 * 1024 * 1024;
const fileNames = new Set(["Read", "Write", "Edit", "Glob", "Grep"]);

type Params = Record<string, unknown>;
type Entry = {
  params: Params;
  search: boolean;
  bytes: number;
  timer?: ReturnType<typeof setTimeout>;
  send: () => void;
  reject: (error: Error) => void;
  cancel: () => void;
};

function record(value: unknown): value is Params {
  return typeof value === "object" && value !== null;
}

function full() {
  return Object.assign(new Error("Host file dispatch queue is full"), { errorCode: ErrorCodes.HOST_OVERLOADED });
}

/** Per-child flow control. The Host still validates each ticket and owns all
 * permission, filesystem identity, ordering and execution decisions. */
export class FileDispatch {
  private waiting: Entry[] = [];
  private active = 0;
  private searches = 0;
  private bytes = 0;
  // Track unsent predecessors so a full window cannot block its own writes.
  private tickets = new Map<string, { batchId: string; readOnly: boolean }>();
  private batches = new Map<string, { session: string; tickets: string[] }>();
  private closed = false;

  private removeTicket(ticket: unknown) {
    if (typeof ticket !== "string") return;
    const id = this.tickets.get(ticket)?.batchId;
    if (!id) return;
    this.tickets.delete(ticket);
    const batch = this.batches.get(id);
    if (!batch) return;
    batch.tickets = batch.tickets.filter(t => t !== ticket);
    if (!batch.tickets.length) this.batches.delete(id);
  }

  private ready(entry: Entry) {
    if (entry.search && this.searches >= SEARCH_WINDOW) return false;
    const ticket = entry.params.fileBatchTicket;
    const slot = typeof ticket === "string" ? this.tickets.get(ticket) : undefined;
    if (!slot) return true;
    const batch = this.batches.get(slot.batchId);
    if (!batch) return false;
    for (const prior of batch.tickets) {
      if (prior === ticket) return true;
      // A direct Read can pass unsent searches without occupying a slot
      // needed by an earlier mutation. Host still checks file identities.
      if (entry.params.toolName !== "Read" || !slot.readOnly || !this.tickets.get(prior)?.readOnly) return false;
    }
    return false;
  }

  private remove(index: number) {
    const [entry] = this.waiting.splice(index, 1);
    clearTimeout(entry.timer);
    this.bytes -= entry.bytes;
    return entry;
  }

  private pump() {
    while (!this.closed && this.active < FILE_WINDOW && this.waiting.length) {
      const index = this.waiting.findIndex(entry => this.ready(entry));
      if (index < 0) return;
      const entry = this.remove(index);
      this.removeTicket(entry.params.fileBatchTicket);
      this.active++;
      if (entry.search) this.searches++;
      entry.send();
    }
  }

  close(error: Error) {
    this.closed = true;
    while (this.waiting.length) this.remove(0).reject(error);
    this.batches.clear();
    this.tickets.clear();
  }

  private cancelWhere(matches: (params: Params) => boolean) {
    let found = false;
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      if (!matches(this.waiting[i].params)) continue;
      this.remove(i).cancel();
      found = true;
    }
    return found;
  }

  async call<T>(method: string, params: unknown, timeout: number | undefined, send: (timeout?: number) => Promise<T>): Promise<T> {
    if (this.closed || !record(params)) return send(timeout);
    const { sessionId, toolCallId, toolName, batchId, ticket } = params;
    if (method === "tools.abort" && typeof sessionId === "string" && typeof toolCallId === "string" &&
        this.cancelWhere(p => p.sessionId === sessionId && p.toolCallId === toolCallId && (!toolName || p.toolName === toolName))) {
      return { ok: true, found: true, queued: false, aborted: true } as T;
    }
    if (method === "tools.fileBatchRegister" && typeof batchId === "string" && typeof sessionId === "string") {
      const response = await send(timeout);
      if (!this.closed && record(response) && typeof response.ticket === "string") {
        const batch = this.batches.get(batchId) ?? { session: sessionId, tickets: [] };
        batch.tickets.push(response.ticket);
        const readOnly = toolName === "Read" || toolName === "Glob" || toolName === "Grep";
        this.tickets.set(response.ticket, { batchId, readOnly });
        this.batches.set(batchId, batch);
      }
      return response;
    }
    if (method === "tools.fileBatchAbandon" || method === "tools.fileBatchClose") {
      const response = await send(timeout);
      const id = method === "tools.fileBatchClose" ? batchId : typeof ticket === "string" && this.tickets.get(ticket)?.batchId;
      const batch = typeof id === "string" && this.batches.get(id);
      if (batch && batch.session === sessionId) {
        const retired = method === "tools.fileBatchClose" ? batch.tickets : [ticket];
        this.cancelWhere(p => retired.includes(p.fileBatchTicket));
        for (const t of retired) this.removeTicket(t);
        this.pump();
      }
      return response;
    }
    if (method !== "tools.execute" || typeof toolName !== "string" || !fileNames.has(toolName)) return send(timeout);
    const search = toolName === "Glob" || toolName === "Grep";
    const start = performance.now();
    return new Promise<T>((resolve, reject) => {
      const entry: Entry = {
        params, search, bytes: 0, reject,
        cancel: () => resolve({ ok: false, isError: true, errorCode: "TOOL_ABORTED", content: "Tool execution aborted" } as T),
        send: () => {
          const remaining = timeout === undefined ? undefined : Math.max(1, timeout - Math.floor(performance.now() - start));
          void send(remaining).then(resolve, reject).finally(() => {
            this.active--;
            if (search) this.searches--;
            this.pump();
          });
        },
      };
      if (this.active >= FILE_WINDOW || !this.ready(entry)) {
        if (this.waiting.length >= MAX_WAITING) return reject(full());
        entry.bytes = Buffer.byteLength(JSON.stringify(params));
        if (this.bytes + entry.bytes > MAX_WAITING_BYTES) return reject(full());
        this.bytes += entry.bytes;
        entry.timer = setTimeout(() => {
          const i = this.waiting.indexOf(entry);
          if (i < 0) return;
          this.remove(i).reject(Object.assign(new Error("Timed out before Host file dispatch"), {
            errorCode: ErrorCodes.TOOL_TIMEOUT,
          }));
        }, Math.min(timeout ?? TOOL_QUEUE_WAIT_MS, TOOL_QUEUE_WAIT_MS));
      }
      this.waiting.push(entry);
      this.pump();
    });
  }
}

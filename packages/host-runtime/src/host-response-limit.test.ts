import * as childProcess from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { HostProcess } from "./host-process.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof childProcess>(),
  spawn: vi.fn(),
}));

const maxResponseLineCodeUnits = 256;
const privatePayload = "private text 中🙂\u2028\u2029";

type Request = { id: string; method: string; params: { id?: string; sessionId?: string; toolCallId?: string; toolName?: string } };
const frame = (value: unknown) => `${JSON.stringify(value)}\n`;

function fixture() {
  const child = new childProcess.ChildProcess();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, { stdin, stdout, stderr });
  stdin.on("end", () => {
    stdout.end();
    stderr.end();
    child.emit("exit", 0, null);
  });
  const requests: Request[] = [];
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    for (const line of chunk.trimEnd().split("\n")) requests.push(JSON.parse(line));
  });
  vi.mocked(childProcess.spawn).mockReturnValueOnce(child);
  const host = new HostProcess({
    binaryPath: "unused-host-binary",
    dataDir: "unused-data-dir",
    maxResponseLineCodeUnits,
    onStderr: () => {},
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  return { host, stdout, requests, warn };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("rejects only the matching session RPC and keeps the same child available", async () => {
  const { host, stdout, requests, warn } = fixture();
  try {
    const first = host.call("session.get", { id: "session-a" }, 1000);
    const rejected = expect(first).rejects.toMatchObject({
      code: 1002,
      errorCode: "LIMIT_EXCEEDED",
      data: { scope: "host-response", method: "session.get", limitCodeUnits: maxResponseLineCodeUnits },
    });
    const second = host.call("session.get", { id: "session-b" }, 1000);
    const fulfilled = expect(second).resolves.toEqual({ session: { messages: [{ content: privatePayload }] } });
    const over = Buffer.from(frame({
      jsonrpc: "2.0", id: requests[0].id, result: privatePayload.repeat(64),
    }));
    const valid = Buffer.from(frame({
      jsonrpc: "2.0", id: requests[1].id, result: { session: { messages: [{ content: privatePayload }] } },
    }));
    stdout.write(over.subarray(0, 22));
    stdout.write(over.subarray(22, over.length - 8));
    stdout.write(Buffer.concat([over.subarray(over.length - 8), valid]));
    await Promise.all([rejected, fulfilled]);
    expect(host.isAvailable()).toBe(true);
    expect(requests.map(({ params }) => params.id)).toEqual(["session-a", "session-b"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain(privatePayload);
    expect(String(warn.mock.calls[0][0])).not.toContain(requests[0].id);

    const health = host.call("app.health", {}, 1000);
    stdout.write(frame({ id: requests[2].id, result: { ok: true } }));
    await expect(health).resolves.toEqual({ ok: true });
  } finally {
    await host.dispose();
  }
});

it("ignores an oversized frame with a nested or unknown ID", async () => {
  const { host, stdout, requests, warn } = fixture();
  try {
    const pending = host.call("app.health", {}, 1000);
    const fulfilled = expect(pending).resolves.toEqual({ ok: true });
    const [{ id }] = requests;
    stdout.write(
      frame({ method: "probe", params: { id, content: privatePayload.repeat(32) } }) +
      frame({ id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", result: privatePayload.repeat(32) }) +
      frame({ id, result: { ok: true } }),
    );
    await fulfilled;
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    await host.dispose();
  }
});

it("accepts multibyte text at the exact decoded string length ceiling", async () => {
  const { host, stdout, requests, warn } = fixture();
  try {
    const pending = host.call("session.get", { id: "session-a" }, 1000);
    const envelope = { jsonrpc: "2.0", id: requests[0].id, result: "" };
    const width = maxResponseLineCodeUnits - JSON.stringify(envelope).length;
    envelope.result = "中".repeat(width - 2) + "🙂";
    const wire = Buffer.from(`${JSON.stringify(envelope)}\r\n`);
    expect(wire.length).toBeGreaterThan(maxResponseLineCodeUnits);
    stdout.write(wire.subarray(0, wire.length - 3));
    stdout.write(wire.subarray(wire.length - 3));
    await expect(pending).resolves.toBe(envelope.result);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await host.dispose();
  }
});

function fileCall(toolName: string, toolCallId: string, fileBatchTicket?: string) {
  return { sessionId: "s", toolName, toolCallId, fileBatchTicket, args: { path: toolCallId } };
}

it("paces a 128-call search burst and leaves room for reads, writes and control RPCs", async () => {
  const { host, stdout, requests } = fixture();
  const searches = Array.from({ length: 128 }, (_, i) => host.call("tools.execute", fileCall("Glob", `g${i}`)));
  const other = [host.call("tools.execute", fileCall("Read", "r")), host.call("tools.execute", fileCall("Write", "w")), host.call("app.health")];
  const done = Promise.allSettled([...searches, ...other]);
  try {
    expect(requests.filter(r => r.params.toolName === "Glob")).toHaveLength(4);
    expect(requests.slice(-3).map(r => r.params.toolCallId ?? r.method)).toEqual(["r", "w", "app.health"]);
    for (let i = 0; i < 131; i++) {
      stdout.write(frame({ id: requests[i].id, result: { ok: true } }));
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect((await done).every(r => r.status === "fulfilled")).toBe(true);
    expect(new Set(requests.map(r => r.params.toolCallId)).size).toBe(131);
  } finally { await host.dispose(); await done; }
});

it("cancels an unsent write and disposes the remaining backlog without late dispatch", async () => {
  const { host, requests } = fixture();
  const calls = Array.from({ length: 128 }, (_, i) => host.call("tools.execute", fileCall("Write", `w${i}`)));
  const done = Promise.allSettled(calls);
  try {
    expect(requests).toHaveLength(16);
    await expect(host.call("tools.abort", fileCall("Write", "w64"))).resolves.toMatchObject({ aborted: true });
    await expect(calls[64]).resolves.toMatchObject({ ok: false, errorCode: "TOOL_ABORTED" });
  } finally { await host.dispose(); await done; }
  expect(requests).toHaveLength(16);
  expect((await done).filter(r => r.status === "rejected")).toHaveLength(127);
});

it("keeps a late batch predecessor dispatchable when its successors arrive first", async () => {
  const { host, stdout, requests } = fixture();
  const slots = Array.from({ length: 24 }, (_, i) => fileCall("Write", `w${i}`, `ticket-${i}`));
  for (const [ordinal, slot] of slots.entries()) {
    const registered = host.call("tools.fileBatchRegister", { ...slot, batchId: "b", ordinal });
    stdout.write(frame({ id: requests.at(-1)?.id, result: { ticket: slot.fileBatchTicket } }));
    await registered;
  }
  requests.length = 0;
  const done = Promise.allSettled(slots.reverse().map(slot => host.call("tools.execute", slot)));
  try {
    expect(requests[0].params.toolCallId).toBe("w0");
    for (let i = 0; i < 24; i++) {
      expect(requests[i].params.toolCallId).toBe(`w${i}`);
      stdout.write(frame({ id: requests[i].id, result: { ok: true } }));
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect((await done).every(r => r.status === "fulfilled")).toBe(true);
  } finally { await host.dispose(); await done; }
});

it("lets a ticketed Read pass queued searches but holds the next mutation", async () => {
  const { host, stdout, requests } = fixture();
  const slots = ["Glob", "Grep", "Glob", "Grep", "Glob", "Read", "Write", "Read"]
    .map((name, i) => fileCall(name, `c${i}`, `ticket-${i}`));
  for (const [ordinal, slot] of slots.entries()) {
    const registered = host.call("tools.fileBatchRegister", { ...slot, batchId: "mixed", ordinal });
    stdout.write(frame({ id: requests.at(-1)?.id, result: { ticket: slot.fileBatchTicket } }));
    await registered;
  }
  requests.length = 0;
  const done = Promise.allSettled(slots.map(slot => host.call("tools.execute", slot)));
  try {
    expect(requests.map(r => r.params.toolCallId)).toEqual(["c0", "c1", "c2", "c3", "c5"]);
    stdout.write(frame({ id: requests[0].id, result: { ok: true } }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(requests.slice(5).map(r => r.params.toolCallId)).toEqual(["c4", "c6", "c7"]);
  } finally { await host.dispose(); await done; }
});

it("never sends a queued write after its caller deadline", async () => {
  const { host, stdout, requests } = fixture();
  const busy = Promise.allSettled(Array.from({ length: 16 }, (_, i) => host.call("tools.execute", fileCall("Read", `r${i}`))));
  try {
    vi.useFakeTimers();
    const timed = host.call("tools.execute", fileCall("Write", "expires"), 100);
    const expired = expect(timed).rejects.toMatchObject({ errorCode: "TOOL_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(100);
    await expired;
    for (const request of requests.slice()) stdout.write(frame({ id: request.id, result: { ok: true } }));
    await busy;
    expect(requests).toHaveLength(16);
  } finally { vi.useRealTimers(); await host.dispose(); await busy; }
});

/** Admit whole parallel delegate batches before registering their first ticket.
 * Splitting a batch across a semaphore can block its own source-order predecessor.
 * Large single batches retain their existing Host limits and run alone here.
 */
export class DelegateFileWindow {
  private free = 32;
  private waiting: Array<{ size: number; grant: () => void }> = [];

  acquire(width: number, signal?: AbortSignal): Promise<() => void> {
    const size = Math.max(1, Math.min(32, width));
    return new Promise((resolve, reject) => {
      const abort = () => {
        const index = this.waiting.indexOf(entry);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(new DOMException("File batch cancelled before registration", "AbortError"));
        this.dispatch();
      };
      const entry = { size, grant: () => {
        signal?.removeEventListener("abort", abort);
        let held = true;
        const release = () => {
          if (!held) return;
          held = false;
          signal?.removeEventListener("abort", release);
          this.free += size;
          this.dispatch();
        };
        signal?.addEventListener("abort", release, { once: true });
        resolve(release);
      } };
      if (signal?.aborted) { abort(); return; }
      // A parent can run at most 64 delegates, each preparing one response.
      if (this.waiting.length >= 64) { reject(new Error("Delegate file batch queue is full")); return; }
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.push(entry);
      this.dispatch();
    });
  }

  private dispatch(): void {
    while (this.waiting[0] && this.waiting[0].size <= this.free) {
      const entry = this.waiting.shift()!;
      this.free -= entry.size;
      entry.grant();
    }
  }
}

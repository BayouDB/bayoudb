// Reserve a pool slot before postgres.js queues a transaction. Waiting calls
// can then leave immediately on cancellation without opening a transaction.
export class Admission {
  private waiting = new Set<() => void>();
  private capacity: number;
  constructor(private available: number) {
    this.capacity = 4 * available;
  }

  // Bound queued work and retained results together, separately from DB slots.
  reserve() {
    if (!this.capacity) return;
    this.capacity--;
    let held = true;
    return () => {
      if (held) this.capacity++;
      held = false;
    };
  }

  async run<T>(signal: AbortSignal, evaluate: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.available) this.available--;
    else {
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          this.waiting.delete(grant);
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.waiting.delete(grant);
          reject(signal.reason);
        };
        this.waiting.add(grant);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
    try {
      signal.throwIfAborted();
      return await evaluate();
    } finally {
      const next = this.waiting.values().next().value;
      if (next) next();
      else this.available++;
    }
  }
}

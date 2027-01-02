/** Coalesce editor changes, without re-running on mount or Grafana prop echoes. */
export class FormulaAutoRun {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private baselineKey: string, private readonly delayMs = 400) {}

  update(key: string, ready: boolean, run: () => void, stillCurrent: () => boolean = () => true): void {
    this.cancel();
    if (!ready || key === this.baselineKey) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (stillCurrent()) this.runNow(key, run);
    }, this.delayMs);
  }

  runNow(key: string, run: () => void): void {
    this.rebase(key);
    run();
  }

  /** A run or an accepted host replacement establishes the baseline without queuing another run. */
  rebase(key: string): void {
    this.cancel();
    this.baselineKey = key;
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** Coalesce editor changes, without re-running on mount or Grafana prop echoes. */
export class FormulaAutoRun {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private lastRunKey: string, private readonly delayMs = 400) {}

  update(key: string, ready: boolean, run: () => void): void {
    this.cancel();
    if (!ready || key === this.lastRunKey) return;
    this.timer = setTimeout(() => this.runNow(key, run), this.delayMs);
  }

  runNow(key: string, run: () => void): void {
    this.cancel();
    this.lastRunKey = key;
    run();
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

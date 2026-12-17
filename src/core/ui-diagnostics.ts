/** Log locations and error classes, never an exception's potentially private message. */
export function uiFailureLocation(value: unknown): string {
  if (!(value instanceof Error)) return `non-error (${typeof value})`;
  const name = /^[A-Za-z]+Error$/.test(value.name) ? value.name : "Error";
  const frames = value.stack?.split("\n").slice(1, 5).map(line => line.trim()).filter(line => line.startsWith("at ")) ?? [];
  return [name, ...frames].join(" | ").slice(0, 1200);
}

/** A failed frame must release the running flag, otherwise ensureRunning can
 * never schedule another frame. Backoff prevents a persistent failure spinning. */
export class FrameRecovery {
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  get waiting() { return this.timer != null; }
  succeeded() { this.failures = 0; }
  failed(restart: () => void): boolean {
    if (this.waiting) return false;
    const report = this.failures++ === 0;
    const delay = Math.min(1000 * 2 ** Math.min(this.failures - 1, 4), 15000);
    this.timer = setTimeout(() => {this.timer = undefined; restart();}, delay);
    return report;
  }
}

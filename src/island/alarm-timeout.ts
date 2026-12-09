export const ALARM_TIMEOUT_MS = 15_000;

/** An absolute reading period: hovering never postpones an unanswered alarm. */
export class AlarmTimeout {
  private timer?: number;
  private key: string | null = null;
  private deadline: number | null = null;
  get dueAt() { return this.deadline; }
  private fold: () => void;
  constructor(fold: () => void) { this.fold = fold; }
  show(key: string) {
    if (this.key === key && this.timer != null) return;
    this.hide();
    this.key = key;
    this.deadline = performance.now() + ALARM_TIMEOUT_MS;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      this.key = null;
      this.deadline = null;
      this.fold();
    }, ALARM_TIMEOUT_MS);
  }
  hide() {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.key = null;
    this.deadline = null;
  }
}

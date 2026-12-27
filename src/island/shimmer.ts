// The sweep of light over the step an agent is on (.shimmer). A CSS animation of
// background-position restyles the page on every frame of the monitor, stepped or
// not, for as long as the card is open. A slow timer moves it instead, and only
// while a row that shows it is on screen.

/** 25 positions a second: the eye sees no less, the page does a tenth of the work. */
export const SHIMMER_STEP_MS = 40;
const SWEEP_MS = 2200;

/** Where the light is at a given moment, as a background-position. */
export function shimmerPosition(nowMs: number): string {
  return `${(130 - ((nowMs % SWEEP_MS) / SWEEP_MS) * 260).toFixed(1)}% 0`;
}

/** The rows with something to show: the ticker fades the others out, or marks them still. */
function shining(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(".shimmer"))
    .filter((el) => el.style.opacity !== "0" && el.style.animationPlayState !== "paused");
}

export class Shimmer {
  private timer: number | null = null;
  private root: HTMLElement | null = null;

  /** `root` is the view on screen, null when none is. Called after every change of it. */
  sync(root: HTMLElement | null) {
    this.root = root;
    if (this.timer == null && root && shining(root).length > 0) this.step();
  }

  private step = () => {
    this.timer = null;
    const rows = this.root ? shining(this.root) : [];
    if (rows.length === 0) return;
    const position = shimmerPosition(performance.now());
    for (const el of rows) el.style.backgroundPosition = position;
    this.timer = window.setTimeout(this.step, SHIMMER_STEP_MS);
  };
}

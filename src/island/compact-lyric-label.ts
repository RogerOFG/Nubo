import { Bridge } from "../core/bridge";

/** How often the bars ask Rust for Spotify's level: each read is an IPC call and a mixer query. */
export const EQ_READ_MS = 200;
/** What is left of a peak after one read: 0.78 every 90 ms, as before, at the new pace. */
export const EQ_DECAY = Math.pow(0.78, EQ_READ_MS / 90);

export class CompactLyricLabel {
  /** The line, or — when the song has none — five bars dancing, as a sound meter. */
  setLabel(span: HTMLElement, label: string, animate = true) {
    const bars = label === "♪";
    animate = bars && animate;
    if (this.label === label && this.animate === animate) return;
    this.label = label;
    this.animate = animate;
    span.classList.toggle("eq", bars);
    if (!bars) {
      this.stopEq();
      span.classList.remove("fallback");
      span.textContent = label;
      return;
    }
    this.stopEq();
    span.classList.remove("fallback");
    span.textContent = "";
    for (let i = 0; i < 5; i++) {
      const bar = document.createElement("i");
      bar.style.setProperty("--d", `${-i * 0.17}s`);
      span.append(bar);
    }
    if (animate) this.startEq(span);
  }

  private label?: string;
  private animate = false;
  private eqTimer?: number;
  private eqLevel = 0;
  private eqBusy = false;

  /**
   * The bars follow Spotify's loudness (its peak in the Windows mixer, read five
   * times a second; the CSS transition fills in between): they rise at once and
   * fall away. Where the level cannot be read they dance on their own (`fallback`).
   */
  private startEq(span: HTMLElement) {
    const weights = [0.62, 0.9, 1, 0.82, 0.66];
    const timer = window.setInterval(() => {
      if (!span.isConnected) {
        this.animate = false;
        this.stopEq();
        return;
      }
      if (this.eqBusy) return;
      this.eqBusy = true;
      void Bridge.spotifyLevel().then((level) => {
        if (this.eqTimer !== timer) return;
        this.eqBusy = false;
        if (!span.isConnected || !span.classList.contains("eq")) return;
        if (level == null) {
          span.classList.add("fallback");
          this.stopEq();
          return;
        }
        // Peaks of music sit well under 1: lifted so a normal volume fills the bars.
        const lifted = Math.min(1, Math.pow(level, 0.6) * 1.25);
        this.eqLevel = Math.max(lifted, this.eqLevel * EQ_DECAY);
        const bars = span.children;
        for (let i = 0; i < bars.length; i++) {
          const wobble = 0.72 + 0.28 * Math.random();
          const h = 4 + 13 * Math.min(1, this.eqLevel * weights[i] * wobble * 1.15);
          (bars[i] as HTMLElement).style.transform = `scaleY(${(h / 17).toFixed(3)})`;
        }
      });
    }, EQ_READ_MS);
    this.eqTimer = timer;
  }

  private stopEq() {
    if (this.eqTimer != null) window.clearInterval(this.eqTimer);
    this.eqTimer = undefined;
    this.eqBusy = false;
    this.eqLevel = 0;
  }
}

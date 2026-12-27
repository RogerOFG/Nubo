import type { HubContext } from "./shell";

/**
 * Undoes something a page set up (a listener, a timer) when that page is left:
 * at once if it already was while the page was still being drawn.
 */
export function onLeave(ctx: HubContext, undo: () => void) {
  if (ctx.left) return undo();
  const before = ctx.onLeave;
  ctx.onLeave = () => {
    before?.();
    undo();
  };
}

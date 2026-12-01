// The cloud: three round lobes on a flat base with rounded corners, all in units
// of R. Its outline is found ray by ray from the centre, one ray per point of
// the body path.
const CLOUD_LOBES: readonly (readonly [number, number, number])[] = [
  [0.04, -0.05, 0.6], // the big lobe on top
  [-0.65, 0.36, 0.47], // left
  [0.64, 0.3, 0.44], // right
];
/**
 * The base: a rectangle whose underside (y1) is a straight line. The cloud ends
 * there: whatever the lobes or the rectangle would show below that line is cut off.
 */
const CLOUD_BASE = { x0: -0.76, y0: 0.25, x1: 0.76, y1: 0.72, r: 0 };

/** Signed distance to the cloud, in R: negative inside. */
export function cloudDistance(x: number, y: number): number {
  let d = Infinity;
  for (const [cx, cy, r] of CLOUD_LOBES) d = Math.min(d, Math.hypot(x - cx, y - cy) - r);
  const { x0, y0, x1, y1, r } = CLOUD_BASE;
  const qx = Math.abs(x - (x0 + x1) / 2) - ((x1 - x0) / 2 - r);
  const qy = Math.abs(y - (y0 + y1) / 2) - ((y1 - y0) / 2 - r);
  const rect = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  // Cut at the base line: outside is whatever is further out of the shapes or below the line.
  return Math.max(Math.min(d, rect), y - y1);
}

export const BODY_N = 120;

/** Distance from the centre to the cloud's edge along each of BODY_N + 1 rays, in units of R. */
export const CLOUD_R: readonly number[] = (() => {
  const out: number[] = [];
  for (let i = 0; i <= BODY_N; i++) {
    const a = (i / BODY_N) * Math.PI * 2;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    // March out until the ray leaves the cloud, then settle the edge by halving.
    let lo = 0;
    let hi = 0.01;
    while (cloudDistance(dx * hi, dy * hi) <= 0 && hi < 3) {
      lo = hi;
      hi += 0.01;
    }
    for (let k = 0; k < 14; k++) {
      const mid = (lo + hi) / 2;
      if (cloudDistance(dx * mid, dy * mid) <= 0) lo = mid;
      else hi = mid;
    }
    out.push(lo);
  }
  return out;
})();

// Face dimensions in units of R, shared with the wardrobe lenses.
export const EYE_W = 0.12;
export const EYE_H = 0.19;
export const EYE_SP = 0.221;
export const EYE_P = -0.108;

export function cloudOutline(radius: number): Path2D {
  const path = new Path2D();
  for (let i = 0; i <= BODY_N; i++) {
    const angle = i / BODY_N * Math.PI * 2;
    const reach = CLOUD_R[i] * radius;
    const x = Math.cos(angle) * reach;
    const y = Math.sin(angle) * reach;
    if (i === 0) path.moveTo(x, y);
    else path.lineTo(x, y);
  }
  path.closePath();
  return path;
}

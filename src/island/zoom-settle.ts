type ZoomSteps = {
  reposition(): Promise<unknown>;
  fit(dpr: number): Promise<unknown>;
  dpr(): number;
  wait(ms: number): Promise<void>;
};

/** WebView2's raster scale can lag behind the HWND's monitor. A single early
 * correction is not authoritative: place first, then recheck over a bounded
 * settling period. Native fit is idempotent once the two scales agree. */
export async function settleIslandZoom(steps: ZoomSteps) {
  await steps.reposition();
  for (const delay of [0, 150, 350, 700]) {
    if (delay) await steps.wait(delay);
    const before=steps.dpr();
    const changed=await steps.fit(before);
    if(changed) {
      for(let i=0;i<20 && steps.dpr()===before;i++)await steps.wait(25);
    }
  }
}

/**
 * The synthetic bars of `gen_ta09.py`, regenerated in TypeScript: whole numbers from a
 * Park-Miller generator, so both languages produce them exactly. Keep in step with
 * `synth_bars()` there; the test checks the checksum the generator recorded.
 */
export function synthBars(n = 60000, seed = 20261216): number[][] {
  const M = 2147483647;
  let state = seed;
  // 48271 · (M − 1) < 2^53: exact in a double.
  const rnd = (k: number) => { state = (state * 48271) % M; return state % k; };
  const rows: number[][] = [];
  let pc = 100000;
  let pb = 0;
  for (let i = 0; i < n; i++) {
    const g = rnd(100);
    let gap: number;
    if (g < 45) gap = 0;
    else if (g < 70) gap = -rnd(Math.abs(pb) + 1) * (pb > 0 ? 1 : -1);
    else gap = (rnd(300) + 1) * (rnd(2) ? 1 : -1);
    const o = pc + gap;
    const kind = rnd(100);
    let body: number;
    if (kind < 15) body = rnd(3) - 1;
    else if (kind < 45) body = (rnd(40) + 1) * (rnd(2) ? 1 : -1);
    else if (kind < 80) body = (rnd(160) + 40) * (rnd(2) ? 1 : -1);
    else body = (rnd(400) + 200) * (rnd(2) ? 1 : -1);
    const c = o + body;
    const us = rnd(100) < 35 ? 0 : rnd(300) + 1;
    const ls = rnd(100) < 35 ? 0 : rnd(300) + 1;
    rows.push([o, Math.max(o, c) + us, Math.min(o, c) - ls, c]);
    pc = c;
    pb = body;
  }
  return rows;
}

/**
 * R25 reliability — abort Pine runs and compiles at random moments, including while their
 * worker thread is still loading its modules (as a chart does when the user switches
 * symbol or timeframe mid-run). Before the fix this could end the WHOLE process with a
 * V8 fatal error; the process must survive every abort and keep answering.
 *
 * Run (from platform/backend): node --no-maglev --import tsx scripts/repro_worker_abort.ts [--n 120] [--max-delay 400]
 */
import { compilePineInWorker, runPineInWorker } from "../src/pine/runInWorker";

const args = process.argv.slice(2);
const N = Number(args[args.indexOf("--n") + 1] || 120);
const MAX = Number(args[args.indexOf("--max-delay") + 1] || 400);
const SRC = `//@version=6\nindicator("x")\nplot(ta.sma(close, 20))\n`;
const n = 3000;
const bars = { symbol: "X", interval: "5m" as const, time: Array.from({ length: n }, (_, i) => i * 300_000),
  open: Array(n).fill(1), high: Array(n).fill(1), low: Array(n).fill(1), close: Array(n).fill(1),
  volume: Array(n).fill(1), closeTime: Array.from({ length: n }, (_, i) => i * 300_000 + 299_999), length: n };

const kinds: Record<string, number> = {};
async function loop(lane: number): Promise<void> {
  for (let i = lane; i < N; i += 4) {
    const src = `${SRC}// ${i}\n`; // a different text each time: no kept compile
    const ac = new AbortController();
    const delay = Math.floor(Math.random() * MAX);
    setTimeout(() => ac.abort(), delay);
    const out = i % 2 === 0
      ? await runPineInWorker({ source: src, bars, startIdx: 0, endIdx: n - 1, broker: null, timeBudgetMs: 10_000 }, ac.signal)
        .then((o) => o.kind)
      : await compilePineInWorker(src, undefined, ac.signal).then((o) => (o ? "compiled" : "aborted"));
    kinds[out] = (kinds[out] ?? 0) + 1;
  }
}
async function main(): Promise<void> {
  await Promise.all([0, 1, 2, 3].map(loop)); // four at once, as a chart with several studies
  await new Promise((r) => setTimeout(r, 2000)); // let terminated threads finish exiting
  console.log(JSON.stringify({ survived: true, n: N, outcomes: kinds }));
}
void main();

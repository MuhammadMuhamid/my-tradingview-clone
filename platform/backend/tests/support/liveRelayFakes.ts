/**
 * A deterministic clock and upstream for the live relay tests. No network.
 */
import type {
  LiveEvent, LiveUpstream, RelayClock, UpstreamConnection, UpstreamFailure, UpstreamHandlers, UpstreamTick,
} from "../../src/market/liveRelay";

interface Timer { id: number; at: number; fn: () => void; every: number | null }

export class FakeClock implements RelayClock {
  private timers: Timer[] = [];
  private seq = 0;
  constructor(public t: number) {}
  now(): number { return this.t; }
  setTimeout(fn: () => void, ms: number): unknown { return this.add(fn, ms, null); }
  setInterval(fn: () => void, ms: number): unknown { return this.add(fn, ms, ms); }
  clearTimeout(handle: unknown): void { this.timers = this.timers.filter((item) => item.id !== handle); }
  clearInterval(handle: unknown): void { this.clearTimeout(handle); }
  get pending(): number { return this.timers.length; }
  private add(fn: () => void, ms: number, every: number | null): number {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + Math.max(0, ms), fn, every });
    return id;
  }
  /** Run every timer due within `ms`, in time order, letting promises settle between them. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      const next = [...this.timers].sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next || next.at > end) break;
      this.t = next.at;
      if (next.every === null) this.timers = this.timers.filter((item) => item !== next);
      else next.at += next.every;
      next.fn();
      await settle();
    }
    this.t = end;
    await settle();
  }
}

export async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

export class FakeConnection implements UpstreamConnection {
  closed = false;
  constructor(public symbols: string[], private readonly handlers: UpstreamHandlers) {}
  setSymbols(symbols: readonly string[]): void { this.symbols = [...symbols]; }
  close(): void { this.closed = true; }
  ready(): void { this.handlers.onReady(); }
  alive(): void { this.handlers.onAlive(); }
  tick(tick: UpstreamTick): void { this.handlers.onTick(tick); }
  drop(failure?: UpstreamFailure): void {
    if (failure) this.handlers.onFailure(failure);
    this.closed = true;
    this.handlers.onClose();
  }
}

export class FakeUpstream implements LiveUpstream {
  readonly connections: FakeConnection[] = [];
  open(symbols: readonly string[], handlers: UpstreamHandlers): UpstreamConnection {
    const connection = new FakeConnection([...symbols], handlers);
    this.connections.push(connection);
    return connection;
  }
  get last(): FakeConnection { return this.connections[this.connections.length - 1]!; }
  get openCount(): number { return this.connections.filter((item) => !item.closed).length; }
}

/** What a chart holds: bars by open time, joined exactly like the browser does. */
export class ChartModel {
  readonly bars = new Map<number, { time: number; open: number; high: number; low: number; close: number; volume: number }>();
  readonly statuses: string[] = [];
  readonly events: LiveEvent[] = [];
  apply = (event: LiveEvent): void => {
    this.events.push(event);
    if (event.type === "status") this.statuses.push(`${event.status.state}:${event.status.reasonCode}`);
    if (event.type === "bar") this.bars.set(event.bar.time, event.bar);
    if (event.type === "bars" && event.bars.length > 0) {
      // spliceTail: the snapshot is the authority for every slot from its first bar on.
      const boundary = event.bars[0]!.time;
      for (const time of [...this.bars.keys()]) if (time >= boundary) this.bars.delete(time);
      for (const bar of event.bars) this.bars.set(bar.time, bar);
    }
  };
  sorted() { return [...this.bars.values()].sort((a, b) => a.time - b.time); }
  get lastStatus(): string { return this.statuses[this.statuses.length - 1] ?? ""; }
}

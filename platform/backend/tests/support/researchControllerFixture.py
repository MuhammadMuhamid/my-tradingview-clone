"""OWNER17:D1 test support: a REAL Research controller (research `backtester.controller`)
in its explicit test mode, over a fixture research root with one recipe tree
(`controller_test`, run by research `backtester.test_runner`: no engine, no
market data). Usage (PYTHONPATH=<research checkout>):

    python3 researchControllerFixture.py <platform backend> <work dir>

Prints one JSON line {"port", "runs"} and serves on 127.0.0.1 until killed.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from backtester.controller import make_server
from backtester.lifecycle import RunManager


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def main() -> int:
    backend, work = Path(sys.argv[1]), Path(sys.argv[2])
    tree = work / "research" / "trees" / "controller_test"
    write(tree / "tree.json", json.dumps({"id": "controller_test", "strategy": "ma_rr_v9", "timeframe": "15m",
                                          "system": "test", "kind": "search", "status": "current", "label": "Controller fixture"}))
    write(tree / "config.json", json.dumps({"range": {"start": "2025-01-01T00:00:00Z", "end": "now"}, "initialCapital": 10000,
                                            "commissionPct": 0.1, "slippageTicks": 2, "timeframe": "15m", "workers": 1}))
    write(tree / "params.json", json.dumps({"objective": {"min_trades": 50}, "search": {"random_seed": 42},
                                            "parameters": [{"name": "length", "id": "length", "values": [10, 20]}]}))
    write(tree / "base_params.json", "{}")
    write(tree / "coins.txt", "BTCUSDT\nETHUSDT\n")
    write(tree / "optimizer.ts", "// fixture: test mode runs backtester.test_runner instead\n")
    manager = RunManager(work / "research", backend, work / "runtime" / "runs", test_mode=True)
    server = make_server(manager, 0, service_token="")
    print(json.dumps({"port": server.server_address[1], "runs": str(manager.store.root)}), flush=True)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

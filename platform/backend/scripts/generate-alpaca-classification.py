#!/usr/bin/env python3
"""Generate the Platform's ALPACA_EQUITY_CLASSIFICATION_FILE (stock vs ETF).

Source: Nasdaq Trader Symbol Directory (public, no key) — nasdaqlisted.txt and
otherlisted.txt carry an explicit ETF Y/N flag for every US-listed security.
Output: JSON array of {symbol, securityType: "stock"|"etf", source}, matching
platform/backend/src/market/alpacaEquitiesHttp.ts loadAlpacaEquityClassifications.

Excluded on purpose (they are not common stock, and the Platform only knows
stock|etf): test issues, warrants, rights, units, preferreds, notes/debentures.
Excluded symbols are simply not offered in Alpaca search.

Usage: python3 platform/backend/scripts/generate-alpaca-classification.py [output_path]
Default output: ~/.config/trading-scene/alpaca-equity-classification.json (mode 644; public data)
"""
import datetime, json, os, re, sys, tempfile, urllib.request

BASE = "https://www.nasdaqtrader.com/dynamic/SymDir/"
SYMBOL_OK = re.compile(r"^[A-Z][A-Z0-9.-]{0,14}$")
NOT_COMMON = re.compile(r"\b(warrants?|rights?|units?|preferred|preference|notes? due|debentures?|subordinated)\b", re.I)


def fetch(name):
    req = urllib.request.Request(BASE + name, headers={"User-Agent": "trading-scene-local-setup"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8", "replace").splitlines()


def rows(lines):
    header = lines[0].split("|")
    for line in lines[1:]:
        if line.startswith("File Creation Time") or not line.strip():
            continue
        yield dict(zip(header, line.split("|")))


def main():
    out = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "~/.config/trading-scene/alpaca-equity-classification.json")
    today = datetime.date.today().isoformat()
    source = f"Nasdaq Trader Symbol Directory ETF flag ({today})"
    result, skipped = {}, 0
    for fname, sym_col in (("nasdaqlisted.txt", "Symbol"), ("otherlisted.txt", "ACT Symbol")):
        for row in rows(fetch(fname)):
            sym = (row.get(sym_col) or "").strip().upper()
            if row.get("Test Issue") == "Y" or not SYMBOL_OK.match(sym):
                skipped += 1
                continue
            etf = row.get("ETF") == "Y"
            if not etf and NOT_COMMON.search(row.get("Security Name", "")):
                skipped += 1
                continue
            result[sym] = {"symbol": sym, "securityType": "etf" if etf else "stock", "source": source}
    data = sorted(result.values(), key=lambda r: r["symbol"])
    if len(data) < 5000:
        sys.exit(f"refusing to write: only {len(data)} symbols parsed (directory format changed?)")
    os.makedirs(os.path.dirname(out), mode=0o755, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(out), prefix=".classif-")
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    os.chmod(tmp, 0o644)  # public data; containers must be able to read it
    os.replace(tmp, out)
    etfs = sum(1 for r in data if r["securityType"] == "etf")
    print(f"wrote {out}: {len(data)} symbols ({len(data) - etfs} stock, {etfs} etf; {skipped} skipped)")


if __name__ == "__main__":
    main()

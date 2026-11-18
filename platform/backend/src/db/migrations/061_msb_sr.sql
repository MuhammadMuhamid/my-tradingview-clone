INSERT INTO strategies (key, name, description, pine_source)
VALUES (
  'msb_sr',
  'MSB + VWAP + pivots',
  'Long-only 15m: a bullish MSB (ZigZag 5 or 10) confirmed by a close above VWAP and the 50 EMA, optionally after a validated support test on 15m/1h/4h; TP1/TP2 from fixed percentages or daily Fibonacci pivots depending on the 200 EMA, stop at VWAP, 50 EMA, pivot or swing low, break-even after TP1.',
  'MTF Overlay Suite + Market Structure Break & Order Block (EmreKb)'
)
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  pine_source = EXCLUDED.pine_source;

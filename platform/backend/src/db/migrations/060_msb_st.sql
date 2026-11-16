INSERT INTO strategies (key, name, description, pine_source)
VALUES (
  'msb_st',
  'MSB + 4h Supertrend',
  'Long-only: enter on a bullish market structure break (MSB-OB ZigZag) while the 4h Supertrend is green; stop on the 50 EMA, 50% off at +2.5%, the rest trails until a close below the 21 EMA.',
  'Market Structure Break & Order Block (EmreKb)'
)
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  pine_source = EXCLUDED.pine_source;

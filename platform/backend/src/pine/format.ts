/**
 * Number and message formatting for `str.format` and `str.tostring`.
 *
 * Pine's formatting strings are Java's: `str.format` is `MessageFormat`
 * (`"{0} is {1,number,#.##}"`) and a `str.tostring` format such as `"#.##"` is
 * a `DecimalFormat` pattern. This is the subset scripts actually use:
 *
 *  - `{n}`                       an argument; numbers get the default format
 *                                `#,##0.###` (grouped, up to 3 decimals)
 *  - `{n,number}`                the same default
 *  - `{n,number,integer}`        `#,##0`
 *  - `{n,number,percent}`        `#,##0%` (value × 100)
 *  - `{n,number,currency}`       `$#,##0.00` (en-US, as TradingView shows)
 *  - `{n,number,<pattern>}`      a DecimalFormat pattern: `#`, `0`, `,`, `.`,
 *                                `%`, `‰`, quoted literals, `;` negative form
 *  - `'…'` quoting and `''`      literal text / a single quote
 *
 * Rounding is Java's default HALF_EVEN, applied to the exact binary value of
 * the double — so `1.005` (really 1.00499999…) rounds down at 2 places, and
 * the exact tie `0.125` rounds to `0.12`.
 *
 * Two deliberate departures from raw Java DecimalFormat, both matching what
 * TradingView prints rather than what a JVM would:
 *  - an integer part is never empty: `str.tostring(0.5, "#.##")` is "0.5",
 *    not Java's ".5" (Pine's own default format `#.##########` would
 *    otherwise turn every value below 1 into ".x");
 *  - a value that rounds to zero prints without a sign ("0", not "-0").
 *
 * Unsupported (left visible rather than guessed): `date`/`time`/`choice`
 * format types and scientific (`E`) patterns raise an error naming the piece.
 */

export class FormatError extends Error {}

interface Pattern {
  posPrefix: string; posSuffix: string;
  negPrefix: string; negSuffix: string;
  minInt: number; minFrac: number; maxFrac: number;
  grouping: number; // 0 = none
  multiplier: number;
}

const patternCache = new Map<string, Pattern>();

/** Split one affix-number-affix subpattern; quotes make any character literal. */
function parseSub(sub: string): { prefix: string; number: string; suffix: string; mult: number } {
  let prefix = "", number = "", suffix = "", mult = 1;
  let phase = 0; // 0 prefix, 1 number, 2 suffix
  for (let i = 0; i < sub.length; i++) {
    const ch = sub[i]!;
    if (ch === "'") {
      // '' is a literal quote; 'text' is literal text.
      let lit = "";
      if (sub[i + 1] === "'") { lit = "'"; i++; }
      else {
        let j = i + 1;
        while (j < sub.length && sub[j] !== "'") lit += sub[j++];
        i = j;
      }
      if (phase === 1) phase = 2;
      if (phase === 0) prefix += lit; else suffix += lit;
      continue;
    }
    if ("#0,.".includes(ch) && phase < 2) { phase = 1; number += ch; continue; }
    if (ch === "E") throw new FormatError("scientific (E) number patterns are not supported by this engine");
    if (phase === 1) phase = 2;
    if (ch === "%") mult = 100;
    else if (ch === "‰") mult = 1000;
    if (phase === 0) prefix += ch; else suffix += ch;
  }
  return { prefix, number, suffix, mult };
}

export function parseDecimalPattern(pattern: string): Pattern {
  const cached = patternCache.get(pattern);
  if (cached) return cached;
  // `;` outside quotes separates the negative subpattern.
  let split = -1;
  for (let i = 0, q = false; i < pattern.length; i++) {
    if (pattern[i] === "'") q = !q;
    else if (pattern[i] === ";" && !q) { split = i; break; }
  }
  const pos = parseSub(split < 0 ? pattern : pattern.slice(0, split));
  const neg = split < 0 ? null : parseSub(pattern.slice(split + 1));
  const num = pos.number;
  const dot = num.indexOf(".");
  const intPart = (dot < 0 ? num : num.slice(0, dot));
  const fracPart = dot < 0 ? "" : num.slice(dot + 1).replace(/,/g, "");
  const lastComma = intPart.lastIndexOf(",");
  const p: Pattern = {
    posPrefix: pos.prefix, posSuffix: pos.suffix,
    negPrefix: neg ? neg.prefix : `-${pos.prefix}`, negSuffix: neg ? neg.suffix : pos.suffix,
    minInt: (intPart.match(/0/g) ?? []).length,
    minFrac: (fracPart.match(/0/g) ?? []).length,
    // toFixed() accepts at most 100 digits and the tie probe needs 30 more.
    maxFrac: Math.min(fracPart.length, 60),
    grouping: lastComma < 0 ? 0 : intPart.length - lastComma - 1,
    multiplier: pos.mult,
  };
  if (patternCache.size < 256) patternCache.set(pattern, p);
  return p;
}

/**
 * |x| rounded HALF_EVEN to `digits` decimals, as a plain digit string
 * ("123.45"). Uses the exact decimal expansion of the double so ties are
 * only the values that really are ties.
 */
function roundHalfEven(x: number, digits: number): string {
  const ax = Math.abs(x);
  // toFixed switches to exponent notation at 1e21; every double that large
  // is an integer, which BigInt prints exactly.
  if (ax >= 1e21) return digits > 0 ? `${BigInt(ax)}.${"0".repeat(digits)}` : `${BigInt(ax)}`;
  // Java's DigitList starts from the shortest round-trip digits (Double.toString)
  // and uses the exact binary value only to break ties. When the shortest form
  // already fits, it IS the answer: 12345678.9 prints as "12345678.9", never as
  // its binary expansion "12345678.9000000004".
  const shortest = String(ax);
  const dot = shortest.indexOf(".");
  if (!/e/i.test(shortest) && (dot < 0 ? 0 : shortest.length - dot - 1) <= digits) return shortest;
  // toFixed(d) rounds half-up on the exact value; only an EXACT tie differs.
  const probe = ax.toFixed(Math.min(100, digits + 30));
  const cut = probe.indexOf(".") + 1 + digits - (digits === 0 ? 1 : 0);
  const rest = digits === 0 ? probe.slice(probe.indexOf(".") + 1) : probe.slice(cut);
  const isTie = /^50*$/.test(rest);
  if (!isTie) return ax.toFixed(digits);
  // Exact tie: truncate, then round up only if the last kept digit is odd.
  const truncated = digits === 0 ? probe.slice(0, probe.indexOf(".")) : probe.slice(0, cut);
  const lastDigit = Number(truncated[truncated.length - 1]);
  if (lastDigit % 2 === 0) return truncated;
  return ax.toFixed(digits); // half-up from an odd digit is half-even
}

/** Format one number with a DecimalFormat pattern (Java semantics). */
export function formatDecimal(value: number, pattern: string): string {
  if (Number.isNaN(value)) return "NaN";
  const p = parseDecimalPattern(pattern);
  const negative = value < 0;
  if (!Number.isFinite(value)) {
    return `${negative ? p.negPrefix : p.posPrefix}∞${negative ? p.negSuffix : p.posSuffix}`;
  }
  const scaled = value * p.multiplier;
  let digits = roundHalfEven(scaled, p.maxFrac);
  let [ip = "0", fp = ""] = digits.split(".");
  // The shortest-digits path can return fewer than minFrac digits.
  fp = fp.padEnd(p.minFrac, "0");
  // Trim optional fraction digits.
  while (fp.length > p.minFrac && fp.endsWith("0")) fp = fp.slice(0, -1);
  ip = ip.replace(/^0+/, "");
  // At least one integer digit — see the module comment.
  if (ip.length < Math.max(1, p.minInt)) ip = ip.padStart(Math.max(1, p.minInt), "0");
  if (p.grouping > 0 && ip.length > p.grouping) {
    const groups: string[] = [];
    for (let end = ip.length; end > 0; end -= p.grouping) groups.unshift(ip.slice(Math.max(0, end - p.grouping), end));
    ip = groups.join(",");
  }
  digits = fp.length > 0 ? `${ip}.${fp}` : ip;
  // A value that rounds to zero prints without a sign, as Java does.
  const isZero = /^[0.,]*$/.test(digits);
  return negative && !isZero ? `${p.negPrefix}${digits}${p.negSuffix}` : `${p.posPrefix}${digits}${p.posSuffix}`;
}

const NUMBER_STYLES: Record<string, string> = {
  "": "#,##0.###",
  integer: "#,##0",
  percent: "#,##0%",
  currency: "$#,##0.00;-$#,##0.00",
};

export type FormatArg = number | string | boolean | null;

function formatArg(arg: FormatArg | undefined, type: string, style: string, index: number): string {
  if (arg === undefined) return `{${index}}`;
  const t = type.trim().toLowerCase();
  if (t === "") {
    if (typeof arg === "number") return formatDecimal(arg, NUMBER_STYLES[""]!);
    if (arg === null) return "NaN";
    return String(arg);
  }
  if (t === "number") {
    // TradingView trims the style: its own reference example
    // `str.format("{0, number, #.#}", 1.34)` returns "1.3", where Java would
    // keep the leading space as a literal prefix.
    const s = style.trim();
    const pattern = NUMBER_STYLES[s.toLowerCase()] ?? (s === "" ? NUMBER_STYLES[""]! : s);
    const n = typeof arg === "number" ? arg : typeof arg === "boolean" ? (arg ? 1 : 0)
      : arg === null ? NaN : Number(arg);
    if (typeof arg === "string" && Number.isNaN(n)) {
      throw new FormatError(`str.format: argument ${index} is a string, not a number`);
    }
    return formatDecimal(n, pattern);
  }
  throw new FormatError(`str.format: '{${index},${type}}' formats are not supported by this engine`);
}

/** Java MessageFormat subset: see the module comment. */
export function messageFormat(fmt: string, args: FormatArg[]): string {
  let out = "";
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i]!;
    if (ch === "'") {
      if (fmt[i + 1] === "'") { out += "'"; i++; continue; }
      const end = fmt.indexOf("'", i + 1);
      if (end < 0) { out += fmt.slice(i + 1); break; }
      out += fmt.slice(i + 1, end);
      i = end;
      continue;
    }
    if (ch !== "{") { out += ch; continue; }
    // Find the matching close brace (a style may itself contain quoted text).
    let depth = 1, j = i + 1, q = false;
    for (; j < fmt.length; j++) {
      const c = fmt[j]!;
      if (c === "'") q = !q;
      else if (!q && c === "{") depth++;
      else if (!q && c === "}" && --depth === 0) break;
    }
    if (j >= fmt.length) throw new FormatError("str.format: unmatched '{' in the format string");
    const body = fmt.slice(i + 1, j);
    const c1 = body.indexOf(",");
    const idxText = (c1 < 0 ? body : body.slice(0, c1)).trim();
    if (!/^\d+$/.test(idxText)) {
      throw new FormatError(`str.format: '{${body}}' is not a valid argument reference`);
    }
    const index = Number(idxText);
    let type = "", style = "";
    if (c1 >= 0) {
      const rest = body.slice(c1 + 1);
      const c2 = rest.indexOf(",");
      type = c2 < 0 ? rest : rest.slice(0, c2);
      style = c2 < 0 ? "" : rest.slice(c2 + 1);
    }
    out += formatArg(args[index], type, style, index);
    i = j;
  }
  return out;
}

/**
 * K / M / B / T abbreviation used by `format.volume`.
 *
 * The unit is chosen on the ROUNDED value: 999999.6 is "1M", not "1000K", and
 * 999.9996 is "1K", not "1000" (a rounding that reaches 1000 steps up a unit).
 */
export function formatVolume(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  const a = Math.abs(v);
  const units: [number, string][] = [[1, ""], [1e3, "K"], [1e6, "M"], [1e9, "B"], [1e12, "T"]];
  let u = 0;
  while (u + 1 < units.length && a >= units[u + 1]![0]) u++;
  for (; ; u++) {
    const [k, suffix] = units[u]!;
    const text = formatDecimal(v / k, "0.###");
    if (u === units.length - 1 || Math.abs(Number(text)) < 1000) return `${text}${suffix}`;
  }
}

/** Decimal places a tick size carries: 0.01 → 2, 1e-8 → 8, 5 → 0. */
export function tickDecimals(tick: number): number {
  if (!(tick > 0) || !Number.isFinite(tick)) return 0;
  for (let d = 0; d <= 15; d++) {
    const scaled = tick * 10 ** d;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-9 * Math.max(1, scaled)) return d;
  }
  return 15;
}

/**
 * `str.tostring(x, format.mintick)`: x rounded to the nearest multiple of the
 * tick (ties up, as `math.round_to_mintick`), shown with the tick's decimals.
 */
export function formatMintick(v: number, tick: number): string {
  if (Number.isNaN(v)) return "NaN";
  const d = tickDecimals(tick);
  const r = Math.round(v / tick) * tick;
  const out = r.toFixed(d);
  return /^-0(\.0*)?$/.test(out) ? out.slice(1) : out;
}

// =====================================================================================
// MODULE — AUTO FIB RETRACEMENT  (full 22-level port of the TradingView built-in)
// -------------------------------------------------------------------------------------
// The anchor is a ZigZag, ported from the algorithm the built-in reaches through
// `import TradingView/ZigZag/7`. The library is NOT imported, for one concrete reason:
// its ZigZag instance is stateful and owns chart drawings, and this suite needs the
// anchor computed INSIDE request.security() so the fib can be pinned to a higher
// timeframe's swing. A reimplementation can run in a requested context; a drawing-owning
// library instance cannot.
//
// The algorithm is the standard Depth + Deviation ZigZag, matching the built-in:
//   * candidate pivots are ta.pivothigh/ta.pivotlow with `depth` bars on each side,
//   * a candidate in the SAME direction as the current pivot replaces it when it is more
//     extreme (the leg extends),
//   * a candidate in the OPPOSITE direction is accepted only when the move from the
//     current pivot exceeds ta.atr(10) / close * 100 * multiplier — the built-in's own
//     deviation expression.
//
// The fib is drawn across the LAST COMPLETED LEG, level 0 on the most recent pivot and
// level 1 on the one before, which is the built-in's orientation. "Reverse" swaps them.
//
// ALL 22 LEVELS are here now, each with its own show / value / colour input, at the
// built-in's defaults and colours, with linefills between adjacent visible levels. The
// earlier version of this module shipped only the 11 that are on by default.
//
// DEVIATION FROM THE BUILT-IN, STATED PLAINLY: the built-in calls runtime.error() when
// fewer than two pivots exist. That would kill every other module in this script, so
// this module draws nothing until two pivots exist. Its label padding trick (a run of
// invisible characters to fake alignment) is also not reproduced; labels are anchored
// with style_label_right / style_label_left instead, which lands in the same place
// without the hack.
// =====================================================================================
const string GRP_AF = "Auto fib retracement"

bool          afOn      = input.bool(false, "Enable auto fib", group = GRP_AF)
simple float  afDev     = input.float(3.0, "Deviation", minval = 0, step = 0.5, inline = "af1", group = GRP_AF,
     tooltip = "Multiplier on how far price must move from the previous pivot, as a share of ATR(10), before a new pivot is accepted.", display = display.none)
simple int    afDepth   = input.int(10, "Depth", minval = 2, inline = "af1", group = GRP_AF,
     tooltip = "Bars required on each side of a candidate pivot.", display = display.none)
simple string afTf      = input.timeframe("", "Timeframe", inline = "af1", group = GRP_AF, display = display.none)
bool          afReverse = input.bool(false, "Reverse", inline = "af2", group = GRP_AF, display = display.none)
bool          afExtLeft = input.bool(false, "Extend left", inline = "af2", group = GRP_AF, display = display.none)
bool          afExtRight = input.bool(true, "Extend right", inline = "af2", group = GRP_AF, display = display.none)
bool          afShowLvls = input.bool(true, "Show levels", inline = "af3", group = GRP_AF, display = display.none)
string        afLvlFmt  = input.string("Values", "", options = ["Values", "Percent"], inline = "af3", group = GRP_AF, display = display.none)
bool          afShowPx  = input.bool(true, "Show prices", inline = "af3", group = GRP_AF, display = display.none)
string        afLabelPos = input.string("Left", "Labels position", options = ["Left", "Right"], inline = "af4", group = GRP_AF, display = display.none)
bool          afShowLeg = input.bool(true, "Show the zigzag leg", inline = "af4", group = GRP_AF, display = display.none)
bool          afShowFill = input.bool(true, "Fill between levels", inline = "af5", group = GRP_AF, display = display.none)
int           afBgTransp = input.int(85, "Background transparency", minval = 0, maxval = 100, inline = "af5", group = GRP_AF, display = display.none)
bool          afAlerts   = input.bool(false, "Alert on level crossings", group = GRP_AF,
     tooltip = "One consolidated alert naming the level that was crossed. Off by default: twenty-two levels on a fast chart is a lot of alerts.", display = display.none)

// The built-in's 22 levels. Pairs share an inline row exactly as the source lays them out.
bool  afS01 = input.bool(false, "", inline = "afL0", group = GRP_AF, display = display.none)
float afV01 = input.float(-0.65, "", inline = "afL0", group = GRP_AF, display = display.none)
color afC01 = input.color(#009688, "", inline = "afL0", group = GRP_AF, display = display.none)
bool  afS02 = input.bool(false, "", inline = "afL0", group = GRP_AF, display = display.none)
float afV02 = input.float(-0.618, "", inline = "afL0", group = GRP_AF, display = display.none)
color afC02 = input.color(#009688, "", inline = "afL0", group = GRP_AF, display = display.none)

bool  afS03 = input.bool(false, "", inline = "afL1", group = GRP_AF, display = display.none)
float afV03 = input.float(-0.382, "", inline = "afL1", group = GRP_AF, display = display.none)
color afC03 = input.color(#81c784, "", inline = "afL1", group = GRP_AF, display = display.none)
bool  afS04 = input.bool(false, "", inline = "afL1", group = GRP_AF, display = display.none)
float afV04 = input.float(-0.236, "", inline = "afL1", group = GRP_AF, display = display.none)
color afC04 = input.color(#f44336, "", inline = "afL1", group = GRP_AF, display = display.none)

bool  afS05 = input.bool(true, "", inline = "afL2", group = GRP_AF, display = display.none)
float afV05 = input.float(0.0, "", inline = "afL2", group = GRP_AF, display = display.none)
color afC05 = input.color(#787b86, "", inline = "afL2", group = GRP_AF, display = display.none)
bool  afS06 = input.bool(true, "", inline = "afL2", group = GRP_AF, display = display.none)
float afV06 = input.float(0.236, "", inline = "afL2", group = GRP_AF, display = display.none)
color afC06 = input.color(#f44336, "", inline = "afL2", group = GRP_AF, display = display.none)

bool  afS07 = input.bool(true, "", inline = "afL3", group = GRP_AF, display = display.none)
float afV07 = input.float(0.382, "", inline = "afL3", group = GRP_AF, display = display.none)
color afC07 = input.color(#81c784, "", inline = "afL3", group = GRP_AF, display = display.none)
bool  afS08 = input.bool(true, "", inline = "afL3", group = GRP_AF, display = display.none)
float afV08 = input.float(0.5, "", inline = "afL3", group = GRP_AF, display = display.none)
color afC08 = input.color(#4caf50, "", inline = "afL3", group = GRP_AF, display = display.none)

bool  afS09 = input.bool(true, "", inline = "afL4", group = GRP_AF, display = display.none)
float afV09 = input.float(0.618, "", inline = "afL4", group = GRP_AF, display = display.none)
color afC09 = input.color(#009688, "", inline = "afL4", group = GRP_AF, display = display.none)
bool  afS10 = input.bool(false, "", inline = "afL4", group = GRP_AF, display = display.none)
float afV10 = input.float(0.65, "", inline = "afL4", group = GRP_AF, display = display.none)
color afC10 = input.color(#009688, "", inline = "afL4", group = GRP_AF, display = display.none)

bool  afS11 = input.bool(true, "", inline = "afL5", group = GRP_AF, display = display.none)
float afV11 = input.float(0.786, "", inline = "afL5", group = GRP_AF, display = display.none)
color afC11 = input.color(#64b5f6, "", inline = "afL5", group = GRP_AF, display = display.none)
bool  afS12 = input.bool(true, "", inline = "afL5", group = GRP_AF, display = display.none)
float afV12 = input.float(1.0, "", inline = "afL5", group = GRP_AF, display = display.none)
color afC12 = input.color(#787b86, "", inline = "afL5", group = GRP_AF, display = display.none)

bool  afS13 = input.bool(false, "", inline = "afL6", group = GRP_AF, display = display.none)
float afV13 = input.float(1.272, "", inline = "afL6", group = GRP_AF, display = display.none)
color afC13 = input.color(#81c784, "", inline = "afL6", group = GRP_AF, display = display.none)
bool  afS14 = input.bool(false, "", inline = "afL6", group = GRP_AF, display = display.none)
float afV14 = input.float(1.414, "", inline = "afL6", group = GRP_AF, display = display.none)
color afC14 = input.color(#f44336, "", inline = "afL6", group = GRP_AF, display = display.none)

bool  afS15 = input.bool(true, "", inline = "afL7", group = GRP_AF, display = display.none)
float afV15 = input.float(1.618, "", inline = "afL7", group = GRP_AF, display = display.none)
color afC15 = input.color(#2962ff, "", inline = "afL7", group = GRP_AF, display = display.none)
bool  afS16 = input.bool(false, "", inline = "afL7", group = GRP_AF, display = display.none)
float afV16 = input.float(1.65, "", inline = "afL7", group = GRP_AF, display = display.none)
color afC16 = input.color(#2962ff, "", inline = "afL7", group = GRP_AF, display = display.none)

bool  afS17 = input.bool(true, "", inline = "afL8", group = GRP_AF, display = display.none)
float afV17 = input.float(2.618, "", inline = "afL8", group = GRP_AF, display = display.none)
color afC17 = input.color(#f44336, "", inline = "afL8", group = GRP_AF, display = display.none)
bool  afS18 = input.bool(false, "", inline = "afL8", group = GRP_AF, display = display.none)
float afV18 = input.float(2.65, "", inline = "afL8", group = GRP_AF, display = display.none)
color afC18 = input.color(#f44336, "", inline = "afL8", group = GRP_AF, display = display.none)

bool  afS19 = input.bool(true, "", inline = "afL9", group = GRP_AF, display = display.none)
float afV19 = input.float(3.618, "", inline = "afL9", group = GRP_AF, display = display.none)
color afC19 = input.color(#9c27b0, "", inline = "afL9", group = GRP_AF, display = display.none)
bool  afS20 = input.bool(false, "", inline = "afL9", group = GRP_AF, display = display.none)
float afV20 = input.float(3.65, "", inline = "afL9", group = GRP_AF, display = display.none)
color afC20 = input.color(#9c27b0, "", inline = "afL9", group = GRP_AF, display = display.none)

bool  afS21 = input.bool(true, "", inline = "afL10", group = GRP_AF, display = display.none)
float afV21 = input.float(4.236, "", inline = "afL10", group = GRP_AF, display = display.none)
color afC21 = input.color(#e91e63, "", inline = "afL10", group = GRP_AF, display = display.none)
bool  afS22 = input.bool(false, "", inline = "afL10", group = GRP_AF, display = display.none)
float afV22 = input.float(4.618, "", inline = "afL10", group = GRP_AF, display = display.none)
color afC22 = input.color(#81c784, "", inline = "afL10", group = GRP_AF, display = display.none)

// Built once: inputs do not change between bars, so rebuilding these arrays every bar
// would allocate three arrays per bar across the whole history for nothing.
var array<bool>  AF_SHOW = array.from(afS01, afS02, afS03, afS04, afS05, afS06, afS07, afS08,
     afS09, afS10, afS11, afS12, afS13, afS14, afS15, afS16, afS17, afS18, afS19, afS20, afS21, afS22)
var array<float> AF_VALS = array.from(afV01, afV02, afV03, afV04, afV05, afV06, afV07, afV08,
     afV09, afV10, afV11, afV12, afV13, afV14, afV15, afV16, afV17, afV18, afV19, afV20, afV21, afV22)
var array<color> AF_COLS = array.from(afC01, afC02, afC03, afC04, afC05, afC06, afC07, afC08,
     afC09, afC10, afC11, afC12, afC13, afC14, afC15, afC16, afC17, afC18, afC19, afC20, afC21, afC22)

// @function The ZigZag anchor. Returns the last completed leg as
//           [previousPivotTime, previousPivotPrice, lastPivotTime, lastPivotPrice].
//           Runs in the requested context, so an HTF fib is anchored to an HTF swing.
afZigZag(simple int depth, simple float devMult) =>
    float ph = ta.pivothigh(depth, depth)
    float pl = ta.pivotlow(depth, depth)
    float devThreshold = ta.atr(10) / close * 100 * devMult

    var float lastPx = na
    var int   lastT  = na
    var bool  lastIsHigh = false
    var float prevPx = na
    var int   prevT  = na
    var bool  seeded = false

    // A high candidate. time[depth] is the timestamp of the pivot bar itself, not of
    // the bar on which it confirmed.
    if not na(ph)
        int t = time[depth]
        if not seeded
            lastPx := ph
            lastT := t
            lastIsHigh := true
            seeded := true
        else if lastIsHigh
            if ph > lastPx
                lastPx := ph
                lastT := t
        else
            float dev = 100 * (ph - lastPx) / lastPx
            if math.abs(dev) > devThreshold
                prevPx := lastPx
                prevT := lastT
                lastPx := ph
                lastT := t
                lastIsHigh := true

    // A low candidate, same rules mirrored.
    if not na(pl)
        int t = time[depth]
        if not seeded
            lastPx := pl
            lastT := t
            lastIsHigh := false
            seeded := true
        else if not lastIsHigh
            if pl < lastPx
                lastPx := pl
                lastT := t
        else
            float dev = 100 * (pl - lastPx) / lastPx
            if math.abs(dev) > devThreshold
                prevPx := lastPx
                prevT := lastT
                lastPx := pl
                lastT := t
                lastIsHigh := false

    [prevT, prevPx, lastT, lastPx]

// 22 levels + the zigzag leg = 23 lines, 22 labels.
var engPool afPool = engNewPool("Auto fib", 23, 22, 0)

// linefills are not part of the drawing pools (they are tied to their lines), so the
// module tracks and frees them itself on every redraw.
var array<linefill> afFills = array.new<linefill>()

bool afBlk = engWarn("Auto fib", afTf)

// No confirm-on-close shift: a ZigZag pivot is already `depth` bars old by the time it
// exists, so shifting it one more HTF bar would add lag and change nothing.
[afPrevT, afPrevPx, afLastT, afLastPx] = request.security(syminfo.tickerid, engResolve(afTf),
     afZigZag(afDepth, afDev),
     gaps = barmerge.gaps_off, lookahead = barmerge.lookahead_off)

bool  afReady = afOn and not afBlk and not na(afPrevPx) and not na(afLastPx) and afPrevT != afLastT
float afStart = afReverse ? afPrevPx : afLastPx
float afEnd   = afReverse ? afLastPx : afPrevPx
float afSpan  = afEnd - afStart

var string afExtend = extend.none
afExtend := afExtLeft and afExtRight ? extend.both : afExtLeft ? extend.left : afExtRight ? extend.right : extend.none

// @function The label text for one level, following the built-in's format options.
afLabelTxt(float lvl, float price) =>
    string l = afLvlFmt == "Values" ? str.tostring(lvl) : str.tostring(lvl * 100) + "%"
    (afShowLvls ? l : "") + (afShowPx ? " (" + str.tostring(price, format.mintick) + ")" : "")

// Crossing detection runs on every bar, because the level prices exist on every bar even
// though the drawing is rebuilt only on the last one.
string afCrossed = na
if afReady and afAlerts and barstate.isconfirmed
    for [i, lv] in AF_VALS
        if AF_SHOW.get(i)
            float r = afStart + afSpan * lv
            if (close > r and close[1] < r) or (close < r and close[1] > r)
                afCrossed := str.tostring(lv)
if not na(afCrossed)
    alert("Auto fib: " + syminfo.ticker + " crossed level " + afCrossed, alert.freq_once_per_bar_close)

if barstate.islast
    afPool.clear()
    if afFills.size() > 0
        for i = 0 to afFills.size() - 1
            linefill.delete(afFills.get(i))
        afFills.clear()
    if afReady
        if afShowLeg
            afPool.own(line.new(afPrevT, afPrevPx, afLastT, afLastPx, xloc = xloc.bar_time,
                 color = color.gray, width = 1, style = line.style_dashed))
        line afPrevLine = na
        for [i, lv] in AF_VALS
            if AF_SHOW.get(i)
                float price = afStart + afSpan * lv
                color col   = AF_COLS.get(i)
                line lvlLine = afPool.own(line.new(afPrevT, price, afLastT, price, xloc = xloc.bar_time,
                     color = col, width = 1, extend = afExtend))
                int   lx = afLabelPos == "Left" ? afPrevT : afExtRight ? time : afLastT
                afPool.own(label.new(lx, price, afLabelTxt(lv, price), xloc = xloc.bar_time,
                     style = afLabelPos == "Left" ? label.style_label_right : label.style_label_left,
                     textcolor = col, color = #00000000, size = size.small))
                // Fills join each visible level to the previous VISIBLE one, so hiding a
                // level closes the gap rather than leaving a hole in the ladder.
                if afShowFill and not na(afPrevLine)
                    afFills.push(linefill.new(afPrevLine, lvlLine, color.new(col, afBgTransp)))
                afPrevLine := lvlLine

// =====================================================================================
// MODULE — SUPPORT & RESISTANCE, HIGH-VOLUME BOXES
// -------------------------------------------------------------------------------------
// This Pine Script™ code is subject to the terms of the Mozilla Public License 2.0
// at https://mozilla.org/MPL/2.0/
// © ChartPrime
//
// Adapted from "Support and Resistance (High Volume Boxes) [ChartPrime]", Pine v5 -> v6.
// The algorithm is unchanged: signed delta volume is accumulated per bar (positive on an
// up candle, negative on a down one); a pivot LOW whose delta volume is above the recent
// high becomes a support box, a pivot HIGH whose delta volume is below the recent low
// becomes a resistance box; box depth is ATR(200) x the width multiplier; boxes are
// shaded by a volume gradient and restyled when price breaks or holds them.
//
// Changes made for this suite, each for a reason:
//   * identifiers namespaced,
//   * the whole detection runs in the REQUESTED context, so the module can be pinned to
//     a timeframe above the chart like every other module here, and boxes are placed
//     with xloc.bar_time so an HTF box lands correctly on chart bars,
//   * boxes and break labels are owned by capped pools. The source relies on
//     max_boxes_count = 50 and never deletes, so its oldest boxes vanish silently when
//     the cap is reached; here the cap is explicit and visible in the debug table,
//   * the colour gradient is computed as a 0-1 magnitude inside the requested context and
//     applied at chart level, which keeps the request to a single eight-value tuple,
//   * break and hold detection runs on the CHART timeframe against the pulled levels, so
//     a break appears on the bar you are actually looking at,
//   * alertcondition() is not used; this module raises alert() instead, because
//     alertcondition counts against the 64-output plot budget and alert() does not.
//
// REPAINT: no confirm-on-close shift. A pivot is already `lookback` bars old when it
// exists, so delaying it one more HTF bar would add lag and change nothing.
// =====================================================================================
const string GRP_VB = "S&R volume boxes"

bool          vbOn       = input.bool(false, "Enable volume boxes", group = GRP_VB)
simple int    vbLookback = input.int(20, "Lookback period", minval = 1, inline = "vb1", group = GRP_VB, display = display.none)
simple int    vbVolLen   = input.int(2, "Delta volume filter length", minval = 1, inline = "vb1", group = GRP_VB,
     tooltip = "Higher values filter out the low-volume boxes.", display = display.none)
simple string vbTf       = input.timeframe("", "Timeframe", inline = "vb1", group = GRP_VB, display = display.none)
float         vbBoxWidth = input.float(1.0, "Box depth (x ATR 200)", minval = 0, maxval = 1000, step = 0.1, group = GRP_VB, display = display.none)
int           vbMaxBoxes = input.int(10, "Max boxes per side", minval = 1, maxval = 25, group = GRP_VB,
     tooltip = "Oldest box is dropped first. Both sides together also share the script's 500-box limit with the other S&R module.", display = display.none)
color         vbSupCol   = input.color(#089981, "Support", inline = "vb2", group = GRP_VB, display = display.none)
color         vbResCol   = input.color(#f23645, "Resistance", inline = "vb2", group = GRP_VB, display = display.none)
bool          vbShowVol  = input.bool(true, "Print volume in the box", inline = "vb3", group = GRP_VB, display = display.none)
bool          vbShowMarks = input.bool(true, "Break / hold markers", inline = "vb3", group = GRP_VB, display = display.none)
bool          vbShowLbls = input.bool(true, "Break labels", inline = "vb3", group = GRP_VB, display = display.none)
bool          vbAlerts   = input.bool(false, "Break alerts", group = GRP_VB, display = display.none)

// @function Signed delta volume: the source's upAndDownVolume(), which carries the last
//           direction forward on a doji rather than treating it as zero.
vbDeltaVol() =>
    var bool isBuy = true
    isBuy := close > open ? true : close < open ? false : isBuy
    isBuy ? volume : -volume

// @function Everything the module needs from the requested timeframe, in one request.
//           `grad` is the volume's magnitude against its own 25-bar extreme, 0 to 1, so
//           the gradient can be rebuilt at chart level without a second request.
vbCalc(simple int lb, simple int volLen) =>
    float v    = vbDeltaVol()
    float vHi  = ta.highest(v / 2.5, volLen)
    float vLo  = ta.lowest(v / 2.5, volLen)
    float ph   = ta.pivothigh(close, lb, lb)
    float pl   = ta.pivotlow(close, lb, lb)
    float atrv = ta.atr(200)
    // The pivot's OWN timestamp, na on every bar that is not a confirmed pivot. This is
    // what lets the chart side tell a fresh pivot from the same one repeated forward —
    // the same dedupe the Trendlines module uses.
    int   phT  = na(ph) ? na : time[lb]
    int   plT  = na(pl) ? na : time[lb]
    float hi25 = ta.highest(v, 25)
    float lo25 = ta.lowest(v, 25)
    float grad = v >= 0 ? (hi25 > 0 ? math.min(v / hi25, 1) : 0) : (lo25 < 0 ? math.min(v / lo25, 1) : 0)
    [ph, phT, pl, plT, v, vHi, vLo, atrv, grad]

bool vbBlk  = engWarn("Volume boxes", vbTf)
bool vbLive = vbOn and not vbBlk

[vbPh, vbPhT, vbPl, vbPlT, vbVol, vbVolHi, vbVolLo, vbAtr, vbGrad] = request.security(syminfo.tickerid,
     engResolve(vbTf), vbCalc(vbLookback, vbVolLen),
     gaps = barmerge.gaps_off, lookahead = barmerge.lookahead_off)

var engPool vbPool = engNewPool("Volume boxes", 0, vbMaxBoxes * 2, vbMaxBoxes * 2)
vbPool.recap(0, vbMaxBoxes * 2, vbMaxBoxes * 2)

// The live levels. These are plain `var` series so the chart-timeframe crossover tests
// below can reference their history.
var float vbSupLvl  = na    // the pivot low itself
var float vbSupLvl1 = na    // the far edge of the support box
var float vbResLvl  = na
var float vbResLvl1 = na
var box   vbSupBox  = na
var box   vbResBox  = na
var color vbSupShade = na
var color vbResShade = na

int vbTfMs  = engTfSeconds(vbTf) * 1000
int vbBoxMs = math.max(vbTfMs, timeframe.in_seconds(timeframe.period) * 1000)

// A box is created once per FRESH pivot. request.security repeats the last higher
// timeframe value across chart bars, so without this the same box would be rebuilt on
// every bar until the next HTF bar closed.
var int vbLastSupT = na
var int vbLastResT = na

float vbDepth = vbAtr * vbBoxWidth
string vbTxt  = vbShowVol ? "Vol: " + str.tostring(math.round(vbVol, 2)) : ""

if vbLive and not na(vbPlT) and vbPlT != nz(vbLastSupT, 0) and vbVol > vbVolHi
    vbLastSupT := vbPlT
    vbSupLvl   := vbPl
    vbSupLvl1  := vbPl - vbDepth
    vbSupShade := color.from_gradient(math.abs(vbGrad), 0, 1, color.new(vbSupCol, 85), color.new(vbSupCol, 30))
    vbSupBox   := vbPool.own(box.new(vbPlT - vbLookback * vbBoxMs, vbSupLvl, vbPlT, vbSupLvl1,
         xloc = xloc.bar_time, border_color = vbSupCol, border_width = 1, bgcolor = vbSupShade,
         text = vbTxt, text_color = chart.fg_color, text_size = size.small))

if vbLive and not na(vbPhT) and vbPhT != nz(vbLastResT, 0) and vbVol < vbVolLo
    vbLastResT := vbPhT
    vbResLvl   := vbPh
    vbResLvl1  := vbPh + vbDepth
    vbResShade := color.from_gradient(math.abs(vbGrad), 0, 1, color.new(vbResCol, 85), color.new(vbResCol, 30))
    vbResBox   := vbPool.own(box.new(vbPhT - vbLookback * vbBoxMs, vbResLvl1, vbPhT, vbResLvl,
         xloc = xloc.bar_time, border_color = vbResCol, border_width = 1, bgcolor = vbResShade,
         text = vbTxt, text_color = chart.fg_color, text_size = size.small))

// The live box keeps growing to the right, as in the source.
if vbLive and not na(vbSupBox)
    vbSupBox.set_right(time + vbBoxMs)
if vbLive and not na(vbResBox)
    vbResBox.set_right(time + vbBoxMs)

// Break and hold tests, on the CHART timeframe. ta.crossover/ta.crossunder are stateful,
// so they run unconditionally and the `vbLive` gate is applied to the results.
bool vbBreakRes = ta.crossover(low, vbResLvl1)
bool vbResHolds = ta.crossunder(high, vbResLvl)
bool vbSupHolds = ta.crossover(low, vbSupLvl)
bool vbBreakSup = ta.crossunder(high, vbSupLvl1)

if vbLive and vbBreakSup and not na(vbSupBox)
    vbSupBox.set_bgcolor(color.new(vbResCol, 80))
    vbSupBox.set_border_color(vbResCol)
    vbSupBox.set_border_style(line.style_dashed)
if vbLive and vbSupHolds and not na(vbSupBox)
    vbSupBox.set_bgcolor(vbSupShade)
    vbSupBox.set_border_color(vbSupCol)
    vbSupBox.set_border_style(line.style_solid)
if vbLive and vbBreakRes and not na(vbResBox)
    vbResBox.set_bgcolor(color.new(vbSupCol, 80))
    vbResBox.set_border_color(vbSupCol)
    vbResBox.set_border_style(line.style_dashed)
if vbLive and vbResHolds and not na(vbResBox)
    vbResBox.set_bgcolor(vbResShade)
    vbResBox.set_border_color(vbResCol)
    vbResBox.set_border_style(line.style_solid)

// Has a broken level flipped role? The source tracks this so the "holds" marker after a
// break is drawn on the correct side of the bar.
var bool vbResIsSup = false
var bool vbSupIsRes = false
if vbBreakRes
    vbResIsSup := true
else if vbResHolds
    vbResIsSup := false
if vbBreakSup
    vbSupIsRes := true
else if vbSupHolds
    vbSupIsRes := false

bool vbMark = vbLive and vbShowMarks
plotchar(vbMark and vbResHolds ? 1 : na, "Resistance holds", "◆", location.abovebar, #e92929, size = size.tiny, offset = -1)
plotchar(vbMark and vbSupHolds ? 1 : na, "Support holds", "◆", location.belowbar, #20ca26, size = size.tiny, offset = -1)
plotchar(vbMark and vbBreakRes and vbResIsSup[1] ? 1 : na, "Resistance as support holds", "◆", location.belowbar, #20ca26, size = size.tiny, offset = -1)
plotchar(vbMark and vbBreakSup and vbSupIsRes[1] ? 1 : na, "Support as resistance holds", "◆", location.abovebar, #e92929, size = size.tiny, offset = -1)

if vbLive and vbShowLbls and vbBreakSup and not vbSupIsRes[1]
    vbPool.own(label.new(bar_index - 1, vbSupLvl[1], "Break Sup", style = label.style_label_down,
         color = #7e1e1e, textcolor = chart.fg_color, size = size.small))
if vbLive and vbShowLbls and vbBreakRes and not vbResIsSup[1]
    vbPool.own(label.new(bar_index - 1, vbResLvl[1], "Break Res", style = label.style_label_up,
         color = #2b6d2d, textcolor = chart.fg_color, size = size.small))

if vbLive and vbAlerts and barstate.isconfirmed
    if vbBreakSup
        alert("Volume boxes: " + syminfo.ticker + " broke support.", alert.freq_once_per_bar_close)
    if vbBreakRes
        alert("Volume boxes: " + syminfo.ticker + " broke resistance.", alert.freq_once_per_bar_close)

if not vbLive and vbPool.boxes.size() > 0
    vbPool.clear()
    vbSupBox := na
    vbResBox := na


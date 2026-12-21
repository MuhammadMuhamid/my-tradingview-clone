/**
 * R25 §4: the Manual's quick guide, as data.
 *
 * Every topic has the same shape, in the order a non-technical reader needs
 * it: one sentence on what the feature does, numbered steps, one short
 * example — then "More detail" and "Advanced", which stay folded until asked
 * for. Plain strings only, so the topic list can be searched on the client and
 * pinned by tests; the long-form reference further down the page keeps the
 * full technical wording.
 *
 * Every control name here was read from the current source (R25 lead branch):
 * if a label changes on screen, change it here too. Where a behaviour could
 * not be confirmed from the code, the topic says less rather than guess.
 */

export type TopicGroup = "start" | "research" | "trading" | "account";

export interface ManualTopicSpec {
  id: string;
  title: string;
  group: TopicGroup;
  /** One sentence, everyday English: what this feature is for. */
  what: string;
  /** "How to" — numbered steps, each one action. */
  steps: readonly string[];
  /** One short, concrete example. */
  example: string;
  /** Folded: the reasons and the rules a careful user wants. */
  more: readonly string[];
  /** Folded, and hidden in Basic mode: the precise technical behaviour. */
  advanced: readonly string[];
  /** Where to do it. */
  links: readonly { href: string; label: string }[];
}

export const TOPIC_GROUP_TITLES: Record<TopicGroup, string> = {
  start: "Charts and analysis",
  research: "Research and testing",
  trading: "Automation and trading safety",
  account: "Your account",
};

export const TOPICS: readonly ManualTopicSpec[] = [
  {
    id: "guide-chart",
    title: "Getting around the chart",
    group: "start",
    what: "The Chart shows a market's price history and live price, and is where most of Trading Scene starts.",
    steps: [
      "Open Chart from the menu.",
      "To change market, just start typing a name such as BTC anywhere on the chart (or click the symbol name), then pick it from the list.",
      "Pick a timeframe from the buttons at the top — for example 30m for one bar every 30 minutes. The timeframe picker beside them has the rest; star one to keep it on the toolbar.",
      "Scroll on the chart to zoom in or out, and drag it sideways to look further back.",
      "Use the chart-type menu to switch between Candles, Bars, Line, Area and the other styles.",
    ],
    example: "To look at Bitcoin over the last few days: type BTC, pick a Bitcoin market from the list, then pick 30m. If a market says Not available from this location, choose the same coin on another exchange.",
    more: [
      "The small feed badge on each chart says whether prices are live. If it is not live, the last price may be old.",
      "Layouts let you show one to sixteen charts at once. The Sync menu can keep their symbol, timeframe or crosshair together (only the crosshair is synced by default).",
      "The watchlist on the right keeps the markets you follow. Selecting one shows its details panel.",
      "Quick search (⌘K on a Mac, Ctrl+K elsewhere) finds any chart tool or function by name. The ? button opens Help, with Keyboard shortcuts and this Manual.",
    ],
    advanced: [
      "Heikin Ashi, Renko and the other transformed chart types draw prices that never traded. They are for reading the chart only — orders, alerts and backtests always use the real prices.",
      "The full list of chart types, sync switches and feed badge words is in the Reference section further down this page.",
    ],
    links: [{ href: "/chart", label: "Chart" }],
  },
  {
    id: "guide-analysis",
    title: "Analysis views (Technicals, Seasonals, Financials and more)",
    group: "start",
    what: "The analysis workspace gathers everything Trading Scene knows about one market on one page.",
    steps: [
      "On the Chart, look at the symbol name at the top-left. The small round chip at its right end is Instrument views.",
      "Click the chip and choose a view: Chart; Fundamentals (Financials, Network, Derivatives, Ownership, Social); Analysis (Technicals, Seasonals, News). Only the views this market actually has are listed.",
      "The chart area shows that view, with the market's name at the top and its other views in one row beneath it. The chart keeps its state meanwhile; press × at the top right, Esc, or choose Chart in the same menu to go back.",
      "For everything on one page, use the round Analysis button beside the symbol in the watchlist's details panel, or Full analysis in the Technicals panel. Use × at the top right to return.",
    ],
    example: "To see whether a coin usually rises in a particular month, open its analysis workspace and choose Seasonals.",
    more: [
      "Technicals summarises many standard indicators into one rating, with standard pivot levels. It is a summary, not a recommendation.",
      "Seasonals shows how the market moved in each calendar month and year in the past. It is history, not a forecast.",
      "Financials, Derivatives, Network, Ownership, Social and News exist only where a data source covers that market. A view the market does not have is simply not offered; the ⓘ button at the end of the views row (Not covered) lists the missing views and why, instead of showing empty numbers.",
    ],
    advanced: [
      "Every analysis view is read-only: nothing in the workspace places an order or changes a setting.",
    ],
    links: [{ href: "/chart", label: "Chart" }, { href: "/screener", label: "Screener" }],
  },
  {
    id: "guide-alerts",
    title: "Alerts",
    group: "start",
    what: "An alert sends you a notification when something happens on a market. It never places, changes or closes an order.",
    steps: [
      "Open Alerts. Under Notifications on this device, press Enable so this device can receive them (and Test to check).",
      "Pick a market, then press Price alert for a price you type, or Level alert for a level an indicator finds (support and resistance, pivots, Fibonacci).",
      "Choose how often it may fire — Once per bar close is the safest default — and save it.",
      "On the Chart you can also use the bell in the toolbar, click the price scale, or use + Price and the bells in the moving-average panel.",
      "Recently fired, on the Alerts page, shows what fired and whether it reached your devices.",
    ],
    example: "Set a Price alert on Solana (SOL) at 150 to be told when it reaches 150.",
    more: [
      "Once per bar close only reads finished candles. Once per bar and Once per minute may fire before the candle closes, and the condition can become false again before it does.",
      "Once only turns the alert off after it fires once. A cooldown keeps a slow approach from being announced on every bar.",
      "On iPhone, Trading Scene must first be added to the Home Screen before it can send notifications — an Apple requirement.",
    ],
    advanced: [
      "Alerts and automations are kept separate on purpose: the alert runner cannot reach anything that places orders. Starting an automation from the chart is a different dialog, titled Automate trading on …, whose button reads Start trading.",
    ],
    links: [{ href: "/alerts", label: "Alerts" }, { href: "/chart", label: "Chart" }],
  },
  {
    id: "guide-screener",
    title: "Screener",
    group: "start",
    what: "The Screener ranks many markets at once against a checklist of common indicator conditions, in one table.",
    steps: [
      "Open Screener.",
      "Use the filters to narrow the list; More columns shows extra indicator groups.",
      "Click a row to inspect it.",
      "From the row, Open Chart opens that market on the chart, and Create Alert prefills an alert form. Neither one trades.",
    ],
    example: "Filter for markets whose checklist mostly passes on 1h, then open the most interesting one on the chart.",
    more: [
      "The checklist percentages are the share of conditions currently passing. They are not probabilities.",
      "Shariah-eligible only shows what Shariah Mode would let you buy; Show all statuses is the research view.",
      "If the Screener service cannot be reached, the page says Screener service unavailable. rather than showing an empty table.",
    ],
    advanced: [
      "The symbol list, checklist timeframes and presets are shared by the whole installation and read Shared list · view only for other accounts; your filters and columns change only your own view. Backtest · unavailable is deliberate: no strategy is an exact copy of the checklist.",
    ],
    links: [{ href: "/screener", label: "Screener" }],
  },
  {
    id: "guide-manual-order",
    title: "Placing an order by hand",
    group: "trading",
    what: "The chart's Manual order panel lets you buy or sell a crypto Spot market yourself; right now it works with paper and official test (sandbox) accounts only.",
    steps: [
      "On the Chart, open Manual order from the toolbar. The panel says PAPER / TESTNET ONLY.",
      "Check the symbol at the top of the panel — it is the market the order is for.",
      "Choose BUY or SELL, and Market or Limit (a Limit order also needs a Limit price).",
      "Enter the size: a BUY in Quote amount (USDT), a SELL in Base quantity (the coin). The percentage buttons fill it for you, always rounding down.",
      "Press Review BUY or Review SELL, check everything in Confirm manual Spot order, and confirm.",
      "Follow the order on the Orders tab; each row has a Timeline of what happened to it.",
    ],
    example: "Buy 100 USDT of BTC on a testnet account with a Market order, then watch it appear under Orders as Filled.",
    more: [
      "Nothing is sent from the ticket itself — only from the confirmation dialog.",
      "Take profit and stop loss entered here are watched by the Execution Bot after the buy fills; they are not resting orders on the exchange. If the Bot is down, nothing protects the position.",
      "A refused order names who refused it (Shariah policy, Risk limit, Operator halt, Exchange and so on). Read it rather than retrying.",
      "Changing the chart's symbol clears the ticket, on purpose.",
    ],
    advanced: [
      "When the Bot tracks positions on the symbol, a SELL asks which one under Position to sell, or you tick Sell from wallet (not tied to a position) explicitly.",
      "The full ticket rules, the order states and the blocked-order chips are in Live and manual trading in the reference below.",
    ],
    links: [{ href: "/chart", label: "Chart" }],
  },
  {
    id: "guide-indicators",
    title: "Indicators",
    group: "start",
    what: "Indicators draw extra lines or panels on the chart, such as moving averages or RSI, calculated from the prices.",
    steps: [
      "On the Chart, click Indicators in the top toolbar (or press /).",
      "Type the indicator's name to search, then click it to add it to the chart.",
      "Its name appears at the top-left of the chart (or of its own panel underneath). Use the buttons beside the name to hide it or remove it.",
    ],
    example: "Add \"Moving Average\" and set its length to 50 to see the average price of the last 50 bars.",
    more: [
      "An indicator only describes past prices. It does not trade, and it does not send alerts unless you create an alert from it.",
      "Some indicators draw on the price chart; others (like RSI) get their own panel below it.",
    ],
    advanced: [
      "Indicators written in Pine Script are added from the Pine Editor tab with Add to chart. Constructs the engine does not support are listed in the editor, never silently faked.",
    ],
    links: [{ href: "/chart", label: "Chart" }],
  },
  {
    id: "guide-strategies",
    title: "Strategies",
    group: "research",
    what: "A strategy is a set of rules that says when to buy and when to sell, which Trading Scene can test on past prices or run for you.",
    steps: [
      "On the Chart, open the workstation dock at the bottom (Positions & Orders, Strategy Tester, Pine Editor). When it is closed, the small dock bar at the bottom of the chart opens it, and Shift+Option+P (Shift+Alt+P on Windows) opens or closes it.",
      "To test a built-in strategy, open Strategy Tester and choose it there.",
      "To use your own Pine Script strategy, open Pine Editor, paste or write it, and click Add to chart.",
      "Before trusting any strategy, test it (see Strategy Tester and Backtesting).",
    ],
    example: "A simple rule set: buy when the 20-bar average crosses above the 50-bar average, sell when it crosses back below.",
    more: [
      "A strategy on the chart, in the Strategy Tester or in Research never places a real order. Only an automation you activate can (see Automations).",
      "Trading Scene trades Spot only: there is no futures, leverage, margin or short selling.",
    ],
    advanced: [
      "A Pine strategy run from the chart's Strategy Tester runs on the Pine engine and is not stored; Research → Optimize stores Pine runs.",
    ],
    links: [{ href: "/chart", label: "Chart" }, { href: "/research", label: "Research" }],
  },
  {
    id: "guide-tester",
    title: "Strategy Tester (under the chart)",
    group: "research",
    what: "The Strategy Tester runs a strategy over the chart's past prices and shows how it would have done, without leaving the chart.",
    steps: [
      "On the Chart, open Strategy Tester in the workstation dock at the bottom. If the dock is closed, click Strategy Tester on the small dock bar at the bottom of the chart, press Shift+Option+P (Shift+Alt+P on Windows), or type Strategy Tester or workstation into Quick search (⌘K / Ctrl+K).",
      "Choose a strategy and check its settings and dates.",
      "Press Run backtest. Nothing runs until you press it.",
      "Read the report tabs: Overview (headline results and equity curve), Performance (detailed figures), Trades analysis (what wins, what loses, and when), List of trades (every trade) and Properties (exactly what was run).",
      "Click a trade in List of trades to see it marked on the chart.",
    ],
    example: "Run a strategy on a Bitcoin market at 30m for the last year, then open List of trades to check its biggest losing trade on the chart.",
    more: [
      "Changing settings or dates afterwards does not re-run a result: the Tester tells you the shown result differs, and you press Run backtest again for a new run.",
      "Each run of a built-in strategy is stored, so the same report also opens in Research. A Pine strategy run from the chart is not stored; Research → Optimize stores Pine runs.",
      "Results include the venue's trading fee (U.S. stocks and ETFs run commission-free). Past results do not promise future results.",
    ],
    advanced: [
      "Properties states what actually ran: the window covered against the window requested, the position size, and whether an entry fills at the next bar's open or at the signal bar's close.",
      "Counts and rates are per entry, so a partial take-profit does not count one trade twice.",
    ],
    links: [{ href: "/chart", label: "Chart" }],
  },
  {
    id: "guide-backtest",
    title: "Backtesting in Research",
    group: "research",
    what: "Research → Backtest tests one set of strategy settings on past prices, including fees, and shows every trade it took.",
    steps: [
      "Open Research. The tabs at the top are Backtest, Optimize, Stress, Results and Computers.",
      "On Backtest, choose the strategy, the market, the timeframe and the date range.",
      "Press Run backtest. The run is queued and shows its progress; you can keep working meanwhile.",
      "When it is done, open it to see the report, its chart and its trades.",
    ],
    example: "Test the same strategy on Ethereum and Solana for the same year to see whether it works beyond one market.",
    more: [
      "Backtest, Optimize and Stress work on crypto Spot markets, U.S. stocks and ETFs, and OANDA FX and metals. Futures, perpetuals and indices cannot be backtested.",
      "A finished backtest is split into Development windows (in sample, then out of sample) and a Validation window — the last fifth by default.",
    ],
    advanced: [
      "The Validation window is not withheld: the headline figures and the equity curve include it, and a different date range moves it. It is a fair check only if you did not tune the strategy while looking at it.",
      "A run that sizes each entry as a percentage of equity compounds, so its windows cannot be scored separately; the report says so instead of showing a meaningless number.",
    ],
    links: [{ href: "/research", label: "Research → Backtest" }],
  },
  {
    id: "guide-optimize",
    title: "Optimization (searching for better settings)",
    group: "research",
    what: "Research → Optimize tries many combinations of a strategy's settings and ranks them.",
    steps: [
      "Open Research → Optimize.",
      "Choose the strategy and market, then type the values to try for each setting, and set Most settings to test.",
      "Press Test N settings (the button counts them for you). The search runs in the background, on your connected Computers when you have them.",
      "Read the ranked table of tested settings, then Research → Results to compare searches and read the out-of-sample check beside each row.",
    ],
    example: "Try moving-average lengths from 10 to 100 to see which lengths held up on data they were not fitted on.",
    more: [
      "The top row is partly luck, because many settings were compared. Prefer settings that also did well on the out-of-sample window.",
      "In Results, Held up? No means the settings did well only on the dates they were searched on. A Yes is necessary but not proof — only forward or paper results are.",
      "Results has a card \"How these numbers were produced — read before trusting one\". Read it before acting on a row.",
    ],
    advanced: [
      "Your own Optimize searches rank on the in-sample part only and show the out-of-sample part beside each row, never used to rank. The recipe leaderboards in Results also ranked candidates on their out-of-sample window, so for them it is not unseen data — the card says so. If no recipe is registered on the server, Results says so instead of showing an empty table.",
    ],
    links: [{ href: "/research?tab=optimize", label: "Research → Optimize" }, { href: "/research?tab=results", label: "Research → Results" }],
  },
  {
    id: "guide-stress",
    title: "Stress testing",
    group: "research",
    what: "Stress runs a strategy through the market's worst past periods to show how fragile it is.",
    steps: [
      "Open Research → Stress.",
      "Choose a benchmark market (often BTC) and press Find the windows to see the worst periods it found.",
      "Choose your strategy and press Run the strategy through them.",
      "Compare the results window by window.",
    ],
    example: "A SOL strategy can be stressed against BTC's worst crashes, because SOL usually fell with BTC.",
    more: [
      "The windows are picked with hindsight. The result shows fragility, not the results to expect.",
      "The benchmark does not have to be the market you trade.",
    ],
    advanced: [
      "Windows are found from benchmark price data alone, before any strategy is named; each window then runs as an ordinary backtest. It is not out-of-sample evidence, and the page says so above every number.",
    ],
    links: [{ href: "/stress", label: "Stress" }],
  },
  {
    id: "guide-computers",
    title: "Computers (compute helpers)",
    group: "research",
    what: "Computers lets your own machines run your backtests and searches, so big jobs finish faster.",
    steps: [
      "Open Research → Computers.",
      "Give it a name and press Connect a computer. A key is shown once, with the commands to run on that computer and to keep it running as a service — copy them, then press Done — I saved the key.",
      "Run the commands on the other computer. It appears in the list as online.",
      "Start a backtest or search as usual; connected computers pick up the work.",
      "To stop using one, disconnect it from the same list (Disconnect now confirms).",
    ],
    example: "Connect a spare desktop so a large optimization runs there while you keep using the chart on your laptop.",
    more: [
      "The list shows which computers are online, what each is doing, and its last CPU and memory reading.",
      "A site that runs no research itself waits for one of your computers. It never sends your runs anywhere else.",
    ],
    advanced: [
      "The exact set-up commands (npm run compute-device, and the script that keeps it running as a service) are shown on the Computers page when you connect. The fuller helper guide is docs/COMPUTE_HELPER.md in the project repository.",
    ],
    links: [{ href: "/research?tab=computers", label: "Research → Computers" }],
  },
  {
    id: "guide-automations",
    title: "Automations",
    group: "trading",
    what: "An automation runs a strategy on one market for you, acting each time a bar closes — on paper (simulated) or live.",
    steps: [
      "Open Trading → Automations and press + New automation.",
      "Fill in Strategy, Saved settings, Symbol, Timeframe and Buy size (in the quote currency, usually USDT).",
      "Under Delivery, choose Paper (simulate fills — no orders) — the safe place to start. The Live choices send real orders.",
      "Press Create automation. It is created paused — nothing starts yet.",
      "To start it, press Activate, read the dialog and tick the box. For a live automation the dialog says that real orders of that size will be sent, and it then asks for your authenticator code (Confirm: start real orders).",
      "Watch it with its Timeline; a paper automation also has Paper results.",
    ],
    example: "Run a strategy on Paper for a few weeks, compare its Paper results with the backtest, and only then consider going live.",
    more: [
      "Paper is not Live: it simulates fills with no slippage and no partial fills, so it proves nothing about real execution.",
      "Off (log only — no orders, no simulation) records signals without doing anything.",
      "States are active, paused and stopped.",
    ],
    advanced: [
      "The Live — custom bot webhook (real orders) and Live — 3Commas signal bot (real orders) deliveries send real orders.",
    ],
    links: [{ href: "/trading", label: "Trading → Automations" }],
  },
  {
    id: "guide-bot",
    title: "Execution Bot: Pause, Halt and dry run",
    group: "trading",
    what: "The Execution Bot is the only part of Trading Scene that places orders on an exchange; its page shows what it is doing and lets you stop it.",
    steps: [
      "Open Trading → Execution Bot.",
      "Check Execution at the top: Dry run (simulated) means the Bot accepts orders and only simulates them — nothing reaches an exchange; Live orders means it sends them.",
      "Find the Your trading card. Its two switches are Pause new entries and Halt all automation.",
      "To stop new buys but let exits continue, press Pause my new entries… and confirm.",
      "To stop all automation for your account — entries and exits — press Halt all my automation… and confirm.",
      "To undo either, press Resume my entries… or Resume my automation….",
    ],
    example: "Expecting big news? Pause new entries: open trades can still take profit or stop out, but nothing new is bought.",
    more: [
      "Pause new entries · exits continue: your automations' exit signals are still sent, and TP/SL, Close and Partial keep working at the Bot.",
      "Halt all automation · entries and exits: nothing automated runs for you until you resume, exits included, and TP/SL is not checked at the Bot. Your own SELL, Close and Partial still work.",
      "Halting sends nothing and closes nothing at the exchange: it does not sell what you hold.",
    ],
    advanced: [
      "The page also shows the halt and pause switches that apply to every account; those are separate from yours.",
      "The same Your trading card also appears on Operations, where it says Dry run · nothing reaches an exchange beside its title when the Bot is in dry run.",
      "If the screen does not update after an order, that is not proof the order failed. Never resubmit — check Positions & Orders and the Journal first.",
    ],
    links: [{ href: "/bot", label: "Execution Bot" }],
  },
  {
    id: "guide-risk",
    title: "Risk limits",
    group: "trading",
    what: "Risk limits cap how much your automation can have at risk, so a bad day cannot grow without limit.",
    steps: [
      "Open Trading → Execution Bot and find Your risk limits, in the Your trading card.",
      "Press Edit my limits….",
      "Set Max total exposure (USDT), Max open trades and the Daily-loss limit (USDT). Leave a field empty to use the installation's value.",
      "Press Save my limits. Each limit then shows how much is used of it.",
    ],
    example: "Set a Daily-loss limit of 200 USDT: if your net realised loss over the rolling window reaches 200, your Bot halt turns on by itself.",
    more: [
      "Each limit is marked yours or installation value, so you can see which one applies.",
      "When the daily-loss limit is reached, the page says so and your halt stays on until you resume it — which is refused while the loss is still at the limit. That automatic halt holds your Bot trading only; it does not stop 3Commas or custom-webhook deliveries.",
    ],
    advanced: [
      "The daily-loss limit is measured over a rolling window of hours shown beside it, not per calendar day. The limits dialog states the full rules again before any change.",
    ],
    links: [{ href: "/bot", label: "Execution Bot" }],
  },
  {
    id: "guide-journal",
    title: "Journal",
    group: "trading",
    what: "The Journal is the record of your orders, signals and paper fills, newest first, with the result where the record proves it.",
    steps: [
      "Open Trading → Journal.",
      "Use From and Through to pick the dates, and Source or Symbol to narrow it.",
      "Choose a Summary grouping (daily, weekly or monthly) to see totals.",
      "Read the environment badge on each row: REAL, PAPER, TESTNET, DRY RUN or UNKNOWN.",
    ],
    example: "To see last month's paper results only, set From and Through to last month and read the Paper evidence card.",
    more: [
      "Real money, paper, testnet, dry-run and unknown totals are kept in separate cards and never added together.",
      "A value that was never recorded shows as Unknown — it is left out of totals rather than counted as zero.",
      "Row times are in your own local time; the From / Through dates are UTC dates, matching the chart's bars.",
    ],
    advanced: [
      "A row whose evidence is incomplete is tagged INCOMPLETE with the reason. A summary that hit its cap says Summary bound reached instead of pretending to be complete; Evidence limits lists what the Journal cannot answer.",
    ],
    links: [{ href: "/journal", label: "Journal" }],
  },
  {
    id: "guide-operations",
    title: "Operations",
    group: "trading",
    what: "Operations shows whether your trading is running, lets you halt it, and lists what works for which market here.",
    steps: [
      "Open Operations.",
      "Read the Your trading card: your halt, your pause and your risk limits — the same card as on the Execution Bot page.",
      "Use What works for which market to see which features each market supports on this installation.",
    ],
    example: "To check at a glance whether your automation is paused or halted, open Operations and read the Your trading card.",
    more: [
      "The installation's global halt, emergency risk limits and live runner are set by its operator, not by each account.",
      "A halt stops automated orders; it does not close positions. Closing, cancelling and tightening a stop stay available to you by hand.",
    ],
    advanced: [
      "The operator's console adds Signal emission, Signal controls (Halt all trading, and Resume trading… with Yes, resume trading), the Live runner and health rows. Healthy appears only on positive evidence; Unknown and No recent evidence are real answers. See Operations in the reference below.",
    ],
    links: [{ href: "/operations", label: "Operations" }],
  },
  {
    id: "guide-shariah",
    title: "Shariah screening",
    group: "trading",
    what: "Shariah screening records, for each asset, a screening decision and the evidence behind it — and, only if you turn Shariah Mode on, blocks new buys of assets that are not Eligible.",
    steps: [
      "Open Shariah screening from the menu.",
      "Check an asset's status and read its evidence: Eligible, Needs review (REVIEW), Excluded, or Not researched (UNSCREENED). A relisted asset shows Needs fresh research (relisted).",
      "Screening labels are information. They block nothing on their own.",
      "Shariah Mode is off unless you turn it on (or your installation already enforced it before each account had its own Mode). When it is on and enforcing, a buy needs Eligible; everything else blocks the buy.",
      "Selling is never blocked by Shariah Mode, in any status.",
    ],
    example: "With Shariah Mode on, a coin still marked REVIEW can be charted and researched, but a new buy of it is refused.",
    more: [
      "REVIEW means not resolved — mixed, unclear or missing evidence. It is never a soft yes. An asset with no decision is never treated as Eligible.",
      "Eligible is the outcome of this screening policy on the evidence recorded. It is not a religious ruling; the methodology is documented separately.",
      "With Shariah Mode on, futures, perpetuals and other conventional derivatives are excluded from new buys automatically, by instrument type.",
      "Each account screens, publishes and enforces its own decisions.",
    ],
    advanced: [
      "Enforcement happens on the server, and the Execution Bot keeps its own floor; the Bot floor states and the full rules are in the Shariah Mode reference section further down.",
      "A stale (relisted) asset needs a full fresh review; its old classification is never simply reconfirmed.",
      "Your own decisions are made on Shariah screening → Research in five steps: choose market and assets, export research files, import and check the results, review (approve or reject), and decision history. The research itself happens outside Trading Scene; nothing is published until you approve it.",
    ],
    links: [{ href: "/shariah", label: "Shariah screening" }],
  },
  {
    id: "guide-profile",
    title: "Profile, settings and two-factor sign-in",
    group: "account",
    what: "Your Profile holds your account details, sign-in security and connected apps.",
    steps: [
      "Open Profile.",
      "Under Two-factor sign-in, verify your email address first if asked (Send verification email).",
      "Press Set up two-factor sign-in (you may be asked for your password).",
      "Scan the QR code with an authenticator app (Apple Passwords, Google Authenticator, Microsoft Authenticator, 1Password or similar).",
      "Type the 6-digit code it shows and press Turn on.",
      "Save your recovery codes with Download .txt, then press I've saved them.",
    ],
    example: "If you lose your phone, sign in with one of the saved recovery codes, then use New recovery codes.",
    more: [
      "With two-factor on, every sign-in asks for a fresh 6-digit code after your password.",
      "Some Execution Bot actions ask for your code again before they run.",
      "To stop using it, choose Turn off, enter your password and a current code, and press Turn off two-factor. New recovery codes replaces the old ones.",
    ],
    advanced: [
      "Any RFC 6238 (TOTP) authenticator app works.",
    ],
    links: [{ href: "/profile", label: "Profile" }],
  },
  {
    id: "guide-mcp",
    title: "Connected AI apps (MCP)",
    group: "account",
    what: "Connected applications lets an AI app such as Claude Code or Codex work with your Trading Scene account, but only in the ways you allow.",
    steps: [
      "Open Profile → Connected applications.",
      "Give the connection a name.",
      "Under What it may do, choose Look only (read-only) or Look and edit my charts, and tick any extra abilities you want.",
      "Confirm with your password or two-factor code and create it. Copy the key (shown only once) into the private file using the command shown, then run the Claude Code or Codex command it gives you. Keys last 90 days.",
      "Your connections are listed below, where you can rename one or revoke its access.",
    ],
    example: "Connect Claude Code with Look only so it can read your charts while you ask it questions; tick See my research results if it should also read your backtests.",
    more: [
      "A connected app can never place orders, see exchange keys, or touch another person's account.",
      "Start with Look only. Add abilities that change things only when you need them.",
    ],
    advanced: [
      "Each connection is listed with what its access can do — read only, run, or change — worked out from its scopes. Computers for research are connected separately, in Research → Computers.",
    ],
    links: [{ href: "/profile", label: "Profile" }],
  },
];

/** Everything a search can match in a topic, lower-cased. */
export function topicSearchText(topic: ManualTopicSpec): string {
  return [topic.title, topic.what, ...topic.steps, topic.example, ...topic.more, ...topic.advanced,
    ...topic.links.map((l) => l.label)].join(" ").toLowerCase();
}

/** The topics a query matches: every word must appear somewhere in the topic. */
export function filterTopics(topics: readonly ManualTopicSpec[], query: string): ManualTopicSpec[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...topics];
  return topics.filter((topic) => {
    const text = topicSearchText(topic);
    return words.every((word) => text.includes(word));
  });
}

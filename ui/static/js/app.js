
// TTC Positions Report - Frontend JavaScript (core + Positions tab)

let isRefreshing = false;
let refreshQueued = false;
// Sort state is per-section (positions/incomplete/watchlist each sort
// independently) and keyed by column key, not raw index, since hide/reorder
// changes which index a column renders at between refreshes.
let currentSort = { positions: null, incomplete: null, watchlist: null };
let refreshInterval;
let cachedData = null;
let optionsBySymbol = {};
let ordersBySymbol = {};
let lastSuccessfulUpdate = null;
// Which Positions rows have their option sub-table open. Lives outside the
// table so the periodic rebuild can re-apply it -- otherwise every
// auto-refresh snapped every expanded row shut.
const expandedOptionSymbols = new Set();
let marketStatusInterval;
let lastConnectionSource = null;
const PREFS_KEY = "ttc_positions_prefs";
const loadedTabs = { positions: true };

const DEFAULT_NOTIFICATION_PREFS = {
    enabled: true,
    position: "bottom-right",
    categories: { refresh: false, dataSource: true, actions: true, errors: true, assignment: true },
};

// Single source of truth for columns across the three Positions-tab tables,
// the CSV exporter, and column customization prefs. `rowIndex` maps a column
// key to its position in the flat per-row array the backend sends for that
// section (see ttc_app/web.py enhance_with_market_data()); a key only lists
// the sections it actually appears in.
const DEFAULT_COLUMN_WIDTH = 120;
// Per-column defaults so headers like "Daily Change %" don't truncate at a
// flat width; Underlying gets extra room per the "a little wider" ask.
const DEFAULT_COLUMN_WIDTHS = {
    underlying: 190, shares: 90, current_price: 140, avg_price: 110,
    daily_change_dollar: 140, daily_change_pct: 130, last_price: 110,
    open: 100, ogap: 100, np: 70, cc: 70, uc: 70, shares_available: 140,
    data_source: 130,
};
function defaultWidthFor(key) {
    return DEFAULT_COLUMN_WIDTHS[key] || DEFAULT_COLUMN_WIDTH;
}

const COLUMN_DEFS = [
    { key: "underlying", label: "Underlying", pinned: true,
      rowIndex: { positions: 0, incomplete: 0, watchlist: 0 } },
    { key: "shares", label: "Shares",
      rowIndex: { positions: 1, incomplete: 1 } },
    { key: "current_price", label: "Current Price",
      rowIndex: { positions: 2, incomplete: 2, watchlist: 1 } },
    { key: "avg_price", label: "Avg Price",
      rowIndex: { positions: 3, incomplete: 3 } },
    { key: "daily_change_dollar", label: "Daily Change $",
      rowIndex: { positions: 4, incomplete: 4, watchlist: 2 } },
    { key: "daily_change_pct", label: "Daily Change %",
      rowIndex: { positions: 5, incomplete: 5, watchlist: 3 } },
    { key: "last_price", label: "Prev Close",
      rowIndex: { positions: 6, incomplete: 6, watchlist: 4 } },
    { key: "open", label: "Open",
      rowIndex: { positions: 7, incomplete: 7, watchlist: 5 } },
    { key: "ogap", label: "OGap",
      rowIndex: { positions: 8, incomplete: 8, watchlist: 6 } },
    { key: "np", label: "NP",
      rowIndex: { positions: 9 } },
    { key: "cc", label: "CC",
      rowIndex: { positions: 10 } },
    { key: "uc", label: "UC",
      rowIndex: { positions: 11 } },
    { key: "shares_available", label: "Shares Available",
      rowIndex: { positions: 12 } },
    // No natural row index -- rendered from getSourceInfo() instead.
    { key: "data_source", label: "Data Source", rowIndex: {} },
];
const COLUMN_DEFS_BY_KEY = Object.fromEntries(COLUMN_DEFS.map(c => [c.key, c]));

function columnKeysForSection(section) {
    return COLUMN_DEFS
        .filter(c => c.key === "data_source" || section in c.rowIndex)
        .map(c => c.key);
}

function rowValue(row, key, section) {
    const def = COLUMN_DEFS_BY_KEY[key];
    if (!def || !(section in def.rowIndex)) return undefined;
    return row[def.rowIndex[section]];
}

const DEFAULT_COLUMN_CONFIG = {
    positions: { hidden: ["data_source"] },
    incomplete: { hidden: ["data_source"] },
    watchlist: { hidden: ["data_source"] },
};

// Column config (order/hidden/widths per section) follows the same
// merge-over-defaults pattern as getNotificationPrefs(), stored in the same
// PREFS_KEY blob. `order` always lists every applicable non-underlying key
// (visible or not) so the Columns modal has something to render a row for;
// `hidden` marks which of those are currently off.
function getColumnConfig(section) {
    const applicable = columnKeysForSection(section);
    const applicableSet = new Set(applicable);
    const saved = (loadPreferences().columns || {})[section] || {};
    const defaults = DEFAULT_COLUMN_CONFIG[section];

    let order = (saved.order || []).filter(k => applicableSet.has(k) && k !== "underlying");
    applicable.forEach(k => { if (k !== "underlying" && !order.includes(k)) order.push(k); });

    const hidden = (saved.hidden !== undefined ? saved.hidden : defaults.hidden)
        .filter(k => applicableSet.has(k));
    const widths = { ...(saved.widths || {}) };

    return { order, hidden, widths };
}

function saveColumnConfig(section, partial) {
    const current = getColumnConfig(section);
    const merged = { ...current, ...partial };
    const allColumns = loadPreferences().columns || {};
    savePreferences({ columns: { ...allColumns, [section]: merged } });
}

function resetColumnConfig(section) {
    const allColumns = loadPreferences().columns || {};
    delete allColumns[section];
    savePreferences({ columns: allColumns });
}

function visibleColumnsForSection(section, config) {
    config = config || getColumnConfig(section);
    const hiddenSet = new Set(config.hidden);
    const orderedKeys = ["underlying", ...config.order.filter(k => !hiddenSet.has(k))];
    return orderedKeys.map(k => COLUMN_DEFS_BY_KEY[k]).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Column help
// ---------------------------------------------------------------------------
// One registry for every table header in the app -- Positions, the option
// sub-table, Tranches, Income -- so a column's explanation lives in exactly
// one place no matter which file renders the header. Positions columns reuse
// their COLUMN_DEFS key verbatim; every other table namespaces its keys
// ("opt.", "tranche.", "income.") because the same word means different
// things in different tabs (Tranches "Premium" is per-lot, Income "Premium"
// is per-period).
//
// Each entry: { what } is plain English, { calc } is the actual arithmetic,
// { note } is anything else worth knowing. `calc` may be a function when the
// text depends on live data (e.g. the configured buyback threshold).
const COLUMN_HELP = {
    // ---- Positions / Incomplete Lots / Watchlist ----
    underlying: {
        what: "The stock this row is about. Click the ticker to open it on TradingView.",
        note: "A number badge means this symbol has open option contracts — click the row to expand them. Other badges: BUYBACK (a written option hit the buyback threshold), EXPIRES TODAY / EXPIRES · ITM (expiration day), ITM · 3d / NEAR · 3d (a written option is in the money or close to its strike, with days left), BELOW COST (a covered call's strike is under what the shares cost), EX-DIV (a written call in the money before an ex-dividend date — early assignment risk), EARNINGS (the company reports before a written option expires), ORDER / STAGED (a working order, or one staged in TWS but not yet transmitted). Hover any badge for the details.",
    },
    shares: {
        what: "Shares of the stock currently held. Negative means a short stock position.",
        calc: "IBKR's position quantity, as-is. 0 shares with an option badge means options only — a cash-secured put with no stock behind it yet.",
    },
    current_price: {
        what: "What the stock is trading at right now.",
        calc: "IBKR's market price (midpoint of bid/ask during the session, last trade otherwise). If IBKR can't price it: Yahoo → Cboe delayed → last price saved in the database.",
        note: "A colored dot next to the price means it did NOT come from IBKR — hover the dot for the source and its age.",
    },
    avg_price: {
        what: "Average cost per share for the whole stock position.",
        calc: "IBKR's average cost, including commissions. This is IBKR's blended number across every lot — the Tranches tab breaks the same shares into individual lots and applies option premium to each.",
    },
    daily_change_dollar: {
        what: "How far the stock has moved per share today.",
        calc: "Current Price − Prev Close. Green above zero, red below.",
    },
    daily_change_pct: {
        what: "Today's move as a percentage of yesterday's close.",
        calc: "(Current Price − Prev Close) ÷ Prev Close.",
    },
    last_price: {
        what: "The previous session's closing price — yesterday's close, not the latest trade. Today's price is Current Price.",
        calc: "IBKR's close for the symbol. Every daily-change number on this row is measured against it.",
    },
    open: {
        what: "Where the stock opened this session.",
        calc: "IBKR's open for the current session.",
    },
    ogap: {
        what: "The overnight gap — how far the stock opened away from where it closed the day before.",
        calc: "Open − Prev Close. Positive gapped up overnight, negative gapped down.",
    },
    np: {
        what: "Put contracts written on this symbol — the cash-secured puts.",
        calc: "Absolute value of the net put position (all put contract quantities for the symbol, summed). 1 contract = an obligation to buy 100 shares at the strike if assigned.",
    },
    cc: {
        what: "Written calls that are covered by shares already held.",
        calc: "The smaller of: whole 100-share lots held, or total call contracts. Only counted when the stock position is long.",
    },
    uc: {
        what: "Written calls with no shares behind them — assignment would mean buying shares at market or going short.",
        calc: "Total call contracts − whole 100-share lots held, floored at 0. With no long stock, every call counts as uncovered.",
    },
    shares_available: {
        what: "Shares not already pledged against written calls — what could be sold without leaving a call uncovered.",
        calc: "Shares − (CC × 100) − (UC × 100). A negative number means calls are written against more shares than are actually held.",
    },
    data_source: {
        what: "Where this row's price came from on the last refresh.",
        calc: "Fallback order: IBKR (live) → Yahoo Finance → Cboe (delayed) → Cached (the last price saved in the database, shown with its age).",
    },

    // ---- Option sub-table (expand a Positions row) ----
    "opt.contract": {
        what: "Whether this contract is a put or a call.",
    },
    "opt.pos": {
        what: "How many contracts are held. Negative means sold/written — the normal case on the wheel.",
        calc: "IBKR's position quantity for the contract. 1 contract = 100 shares.",
    },
    "opt.strike": {
        what: "The contract's strike — the price shares change hands at if it's assigned.",
    },
    "opt.expiry": {
        what: "The date the contract expires.",
    },
    "opt.dte": {
        what: "Days to expiration.",
        calc: "Calendar days from today to the expiration date. 0d expires today; a negative number means it's past expiry and hasn't cleared out of the account yet.",
    },
    "opt.delta": {
        what: "Roughly how much the contract's price moves for a $1 move in the stock — and a rough stand-in for the odds of finishing in the money (0.30 ≈ 30%).",
        calc: "IBKR's model greek. When IBKR sends none (normal outside market hours), the app calculates it with Black-Scholes and marks it with a * — hover for which volatility it used.",
    },
    "opt.theta": {
        what: "Time decay — about what the contract loses in value per day, all else equal. On a written option that decay is working for you.",
        calc: "IBKR's model greek, per share. Multiply by 100 for one contract. A * means the app calculated it because IBKR sent none.",
    },
    "opt.iv": {
        what: "Implied volatility — how much movement the option's price implies, annualized. Higher IV means richer premium.",
        calc: "IBKR's model implied volatility, shown as a percentage. A * means IBKR sent none: it's either the last IV IBKR reported for this contract, or one worked back from the Mark.",
    },
    "opt.entry": {
        what: "The price per share the contract was opened at — on a written option, the premium collected.",
        calc: "IBKR's average cost for the position ÷ the multiplier (100). Multiply by 100 for dollars per contract.",
    },
    "opt.mark": {
        what: "What the contract is worth right now, per share. On a written option that's roughly what it would cost to buy it back and close the trade.",
        calc: "IBKR's market price for the contract — the midpoint of bid/ask during the session, falling back to the last trade, then the previous close. Multiply by 100 for dollars to close one contract.",
        note: "A * after the mark means there was no live bid/ask (common for nearly worthless contracts) — hover it to see whether it's the ask, last trade, or previous close. — means no quote at all. Entry is what came in when it was sold; Mark is what it would cost to get out today. The gap between them is the profit so far.",
    },
    "opt.prem_left": {
        what: "How much of the premium is still at risk on a written option. 20% left means 80% of the premium has already been earned.",
        calc: () => "Mark ÷ Entry × 100. The row turns amber with a BUYBACK TARGET badge at or below "
            + (cachedData && cachedData.buyback_threshold_pct ? cachedData.buyback_threshold_pct + "%" : "the threshold")
            + ", set under Settings → Trading Preferences.",
        note: "On expiration day the buyback alert is replaced by EXPIRES · OTM / EXPIRES · ITM — the only question that day is whether it gets assigned. Blank when IBKR has no quote for the contract.",
    },

    "opt.pl": {
        what: "Profit or loss on this contract so far, in dollars, for the whole position.",
        calc: "(Mark − Entry) × contracts × 100. On a written option: positive means it's cheaper to buy back now than what was collected.",
        note: "Clearer than Prem. Left when a written option has moved against you — 855% left just means it costs 8.5× the premium to close; this shows what that actually is in dollars.",
    },
    "opt.yield": {
        what: "The annualized return this written option was sold for — how hard the collateral is working.",
        calc: "Entry ÷ Strike × 365 ÷ days from opening to expiry. The open date comes from the imported trade history; a * means it's not imported yet and the date the app first saw the position is used instead.",
    },
    "opt.yield_left": {
        what: "The annualized return still left in this written option if held to expiry. When it's low, the collateral may earn more in a new trade.",
        calc: "Time value left ÷ Strike × 365 ÷ days to expiry (at least 1). Time value = Mark minus any in-the-money amount, since that part isn't premium still to be earned. Compare it to the Yield of a fresh trade you'd open instead.",
    },

    // ---- Expiration ladder ----
    "ladder.expiry": {
        what: "An expiration date that has written options on it.",
    },
    "ladder.puts": {
        what: "Written put contracts expiring that day.",
    },
    "ladder.put_capital": {
        what: "The cash it would take to buy the shares if every written put expiring that day were assigned.",
        calc: "Strike × 100 × contracts, summed over that date's written puts. The bar and the % show this date's share of put capital across ALL dates; a date holding 40% or more is marked CROWDED.",
    },
    "ladder.calls": {
        what: "Written call contracts expiring that day.",
    },
    "ladder.call_value": {
        what: "What the shares behind those calls would be sold for if every one were assigned.",
        calc: "Strike × 100 × contracts, summed over that date's written calls.",
    },
    "ladder.itm": {
        what: "How many of that date's written contracts are in the money right now.",
    },
    "ladder.symbols": {
        what: "The underlyings with written options expiring that day.",
    },

    // ---- Tranches tab: open lots ----
    "tranche.opened": {
        what: "The date this lot of shares was acquired, plus badges for how it opened and how long it's been held.",
        calc: "Taken from the imported trade history — either a stock buy or a put assignment (PUT ASSIGNED).",
        note: "SEEDED means the lot predates the imported trade history, so its real open date is unknown and no long/short-term badge is shown.",
    },
    "tranche.qty": {
        what: "Shares in this lot.",
        calc: "Lots are rebuilt FIFO from the trade history, which is the order IBKR actually closed them in. A lot is split only when a covered call needs exactly 100 shares.",
    },
    "tranche.open_price": {
        what: "Price per share paid to open the lot.",
        calc: "The trade price on a buy, or the put's strike on an assignment. Commissions are carried in Premium, not here.",
    },
    "tranche.premium": {
        what: "Net option premium collected against these specific shares.",
        calc: "The assigned put's premium carried into the lot, plus covered-call premium (one contract per 100 shares), minus anything paid to buy those options back. All net of commissions.",
    },
    "tranche.net_basis": {
        what: "The effective cost per share once premium is applied — the real break-even on these shares.",
        calc: "Open Price − (Premium ÷ Qty).",
    },
    "tranche.current": {
        what: "The latest price per share for the symbol.",
        calc: "Live IBKR price when connected, otherwise the most recent price saved in the database.",
    },
    "tranche.unrealized": {
        what: "Where this lot stands right now, premium included.",
        calc: "(Current − Open Price) × Qty + Premium. Blank when no current price is available.",
    },
    "tranche.covering_call": {
        what: "The written call currently covering these shares, if there is one.",
        calc: "Shows the covering call's strike and expiry. When it's there, selling these shares would leave that call uncovered — hence the warning.",
        note: "BELOW COST means assignment at that strike would sell this lot for less than it cost: red if it's below the net basis (a loss even after premium), amber if only below the purchase price.",
    },

    // ---- Tranches tab: closed lots ----
    "tranche.closed": {
        what: "The date the lot was closed out.",
    },
    "tranche.close_price": {
        what: "Price per share the lot went out at.",
        calc: "The sale price, or the call's strike when the shares were called away.",
    },
    "tranche.how": {
        what: "How the lot closed — sold on the open market, or CALLED AWAY by an assigned covered call.",
    },
    "tranche.realized": {
        what: "The final profit or loss on this lot, premium included.",
        calc: "Cash received at close − cash paid at open + all premium attributed to the lot, every piece net of commissions.",
    },

    // ---- Income tab ----
    "income.symbol": {
        what: "The underlying the premium came from.",
        calc: "Every put and call premium event for that symbol, summed across the whole imported history.",
    },
    "income.week": {
        what: "An ISO week, labeled year-Wnn (weeks run Monday through Sunday).",
    },
    "income.month": {
        what: "A calendar month, labeled year-mm.",
    },
    "income.premium_period": {
        what: "Net option premium collected in this period.",
        calc: "Credits from selling puts and calls, minus buybacks, net of commissions — bucketed by each trade's own date.",
        note: "Assignments are not counted again here; that premium was already booked on the day the option was sold.",
    },
    "income.assign_date": {
        what: "When the assignment happened.",
    },
    "income.assign_symbol": {
        what: "The underlying whose shares moved.",
    },
    "income.assign_what": {
        what: "Which direction the shares went: a written put was assigned and shares came in, or a written call was assigned and shares were called away.",
    },
    "income.assign_amount": {
        what: "The cash tied to that assignment event.",
        calc: "On a put assignment: the put premium carried into the new lot of shares. On a called-away lot: the proceeds from the shares going out, net of commissions.",
    },
    "income.card_week": {
        what: "Net option premium collected so far in the current ISO week (Monday through Sunday).",
        calc: "Same arithmetic as the Premium by week table — sales minus buybacks, net of commissions.",
    },
    "income.card_month": {
        what: "Net option premium collected so far in the current calendar month.",
        calc: "Same arithmetic as the Premium by month table — sales minus buybacks, net of commissions.",
    },
    "income.card_realized": {
        what: "Profit and loss already banked from lots that are completely closed out.",
        calc: "Sum of Realized P/L across every closed tranche, which already includes the premium attributed to those lots.",
    },
    "income.card_unrealized": {
        what: "Where all the still-open lots stand right now, premium included.",
        calc: "Summed over open tranches: (Current − Open Price) × Qty + Premium. Shows a dash when no current prices are available.",
    },
    "income.year_premium": {
        what: "Net option premium collected in that year, by the date of each trade.",
        calc: "Sales minus buybacks, net of commissions — the same arithmetic as the rest of this tab.",
        note: "This is cash by trade date, not the taxable amount: for tax, premium on an assigned put adjusts the share basis instead. IBKR's 1099-B is the authority.",
    },
    "income.year_realized": {
        what: "Profit or loss on share lots that were closed in that year.",
        calc: "Sum of Realized P/L for lots closed in the year, which already includes the premium attributed to those lots.",
        note: "Overlaps with the Premium column (a lot's premium is in both), so the two must not be added together.",
    },
    "income.year_lots": {
        what: "How many share lots were closed in that year.",
    },
    "income.year_short": {
        what: "The part of Realized P/L from lots held one year or less.",
        calc: "Holding period = purchase date to sale date. More than 365 days is long-term.",
    },
    "income.year_long": {
        what: "The part of Realized P/L from lots held more than one year.",
    },
    "income.year_unknown": {
        what: "Realized P/L on lots bought before the imported trade history starts, so the app cannot tell how long they were held.",
    },
    "income.year_wash": {
        what: "Lots closed that year that the app flagged as a possible wash sale.",
        calc: "Sold below the purchase price, with the same ticker bought (or put to you) within 30 days before or after. See the Tranches tab for which lots.",
        note: "A heads-up only. It does not check options as replacement shares or other accounts.",
    },
    "income.lb_premium": {
        what: "Net option premium collected on this ticker across the whole imported history.",
    },
    "income.lb_stock_closed": {
        what: "Profit or loss on this ticker's closed share lots, from the share prices alone.",
        calc: "Realized P/L of closed lots minus the premium attributed to them, so premium isn't counted twice.",
    },
    "income.lb_stock_open": {
        what: "Where the shares still held stand against what they cost, premium not included.",
        calc: "(Current price − Open Price) × Qty over open lots. Not locked in — it moves with the stock.",
    },
    "income.lb_total": {
        what: "What this ticker has actually paid, all in.",
        calc: "Premium + Closed shares + Open shares.",
    },
    "income.lb_capital": {
        what: "The average amount of money tied up in this ticker since the first trade in it.",
        calc: "Dollar-days ÷ days since first trade. Dollar-days = each share lot's cost × days held, plus each written put's strike × 100 × days open.",
    },
    "income.lb_annualized": {
        what: "Total as a yearly rate of return on the money that was tied up to earn it.",
        calc: "Total ÷ dollar-days × 365.",
        note: "A * means the ticker holds a lot bought before the imported history: its purchase date is unknown, so its capital isn't counted and this rate reads too high. Very short histories can also swing wildly.",
    },
    "income.outcome_expired": {
        what: "Written options that ran to expiration worthless — the wheel working exactly as intended.",
        calc: "Count of expiry events, and the premium those contracts brought in.",
    },
    "income.outcome_bought_back": {
        what: "Written options closed early by buying them back.",
        calc: "Count of buyback trades, and their net cash effect (a cost, so normally negative).",
    },
    "income.outcome_assigned": {
        what: "Written puts that were assigned, putting shares into the account.",
        calc: "Count of put assignments, and the premium carried into the resulting lots.",
    },
};

// A header label wrapped so it can carry a hover explanation. Used by the
// string-built tables (option sub-table, Tranches, Income); createTable()
// builds the equivalent node directly.
function helpLabel(label, key) {
    return '<span class="th-help" data-help="' + escapeHtml(key) + '">' + escapeHtml(label) + '</span>';
}

// <th> with a help-enabled label, for the string-built tables.
function helpTh(label, key, extraAttrs) {
    return '<th' + (extraAttrs ? ' ' + extraAttrs : '') + '>' + helpLabel(label, key) + '</th>';
}

let helpTipEl = null;

// The tooltip lives on <body>, not inside the <th>. Every table here sits in
// a .table-container with overflow-x:auto, which would clip a tooltip
// rendered as a descendant of the cell.
function ensureHelpTip() {
    if (!helpTipEl) {
        helpTipEl = document.createElement("div");
        helpTipEl.id = "help-tooltip";
        helpTipEl.setAttribute("role", "tooltip");
        document.body.appendChild(helpTipEl);
    }
    return helpTipEl;
}

function showHelpTip(target) {
    const entry = COLUMN_HELP[target.dataset.help];
    if (!entry) return;
    const tip = ensureHelpTip();
    const calc = typeof entry.calc === "function" ? entry.calc() : entry.calc;
    const title = target.dataset.helpTitle || target.textContent.trim();
    let html = '<div class="help-tip-title">' + escapeHtml(title) + '</div>';
    html += '<div class="help-tip-what">' + escapeHtml(entry.what) + '</div>';
    if (calc) {
        html += '<div class="help-tip-calc"><span class="help-tip-label">How it’s calculated</span>'
            + escapeHtml(calc) + '</div>';
    }
    if (entry.note) {
        html += '<div class="help-tip-note">' + escapeHtml(entry.note) + '</div>';
    }
    tip.innerHTML = html;
    tip.classList.add("visible");
    positionHelpTip(target, tip);
}

function positionHelpTip(target, tip) {
    const rect = target.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const margin = 10;

    let top = rect.bottom + 8;
    // Headers are sticky at the top of a scrolling table, so below is almost
    // always right; flip above only when the bottom of the window is closer.
    if (top + tipRect.height > window.innerHeight - margin && rect.top > tipRect.height + margin) {
        top = rect.top - tipRect.height - 8;
    }
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - tipRect.width - margin));

    tip.style.top = Math.round(top) + "px";
    tip.style.left = Math.round(left) + "px";
}

function hideHelpTip() {
    if (helpTipEl) helpTipEl.classList.remove("visible");
}

// Delegated so it keeps working across every table rebuild -- the Positions
// tables are torn down and recreated on each auto-refresh, and the Tranches
// and Income tabs re-render wholesale.
document.addEventListener("mouseover", (e) => {
    const target = e.target.closest("[data-help]");
    if (target) showHelpTip(target);
});
document.addEventListener("mouseout", (e) => {
    if (e.target.closest("[data-help]")) hideHelpTip();
});
document.addEventListener("focusin", (e) => {
    const target = e.target.closest("[data-help]");
    if (target) showHelpTip(target);
});
document.addEventListener("focusout", (e) => {
    if (e.target.closest("[data-help]")) hideHelpTip();
});
window.addEventListener("scroll", hideHelpTip, true);

// Debug logging
function log(msg) {
    console.log("[TTC] " + msg);
}

function loadPreferences() {
    try {
        return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    } catch (e) {
        return {};
    }
}

function savePreferences(prefs) {
    try {
        localStorage.setItem(PREFS_KEY, JSON.stringify({ ...loadPreferences(), ...prefs }));
    } catch (e) {
        log("Failed to save preferences: " + e);
    }
}

function getNotificationPrefs() {
    const saved = loadPreferences().notifications || {};
    return {
        ...DEFAULT_NOTIFICATION_PREFS,
        ...saved,
        categories: { ...DEFAULT_NOTIFICATION_PREFS.categories, ...(saved.categories || {}) },
    };
}

function saveNotificationPrefs(partial) {
    const current = getNotificationPrefs();
    savePreferences({
        notifications: {
            ...current,
            ...partial,
            categories: { ...current.categories, ...(partial.categories || {}) },
        },
    });
}

function applyToastPosition(notif) {
    const container = document.getElementById("toast-container");
    container.classList.toggle("position-top-right", notif.position !== "bottom-right");
    container.classList.toggle("position-bottom-right", notif.position === "bottom-right");
}

function applyPreferences() {
    const prefs = loadPreferences();
    if (prefs.darkMode) {
        document.documentElement.setAttribute("data-theme", "dark");
        document.getElementById("darkModeToggle").innerHTML = '<i class="fas fa-sun"></i>';
    }
    if (prefs.compactView) {
        document.body.classList.add("compact");
    }
    if (prefs.refreshRate !== undefined) {
        document.getElementById("refreshRate").value = prefs.refreshRate;
    }
    if (prefs.collapsedSections) {
        prefs.collapsedSections.forEach(section => {
            const el = document.getElementById(section + "-section");
            if (el) el.classList.add("collapsed");
        });
    }
    applyToastPosition(getNotificationPrefs());
}

// category: "refresh" (routine auto-refresh pings), "dataSource" (IBKR/fallback
// transitions), "actions" (explicit user-initiated feedback), "errors"
function showToast(message, type = "info", duration = 3000, category = "actions") {
    const notif = getNotificationPrefs();
    // "always" = failures Dad must see even with notifications turned off
    if (category !== "always" && (!notif.enabled || notif.categories[category] === false)) return;

    const container = document.getElementById("toast-container");
    const toast = document.createElement("div");
    toast.className = "toast " + type;
    const icons = { success: "fa-check-circle", error: "fa-exclamation-circle", info: "fa-info-circle" };
    toast.innerHTML = '<i class="fas ' + icons[type] + ' toast-icon"></i><span class="toast-message">' + message + '</span><button class="toast-close" onclick="this.parentElement.remove()"><i class="fas fa-times"></i></button>';
    container.appendChild(toast);
    if (duration > 0) {  // 0 = stays until closed (for warnings worth acting on)
        setTimeout(() => {
            toast.style.animation = "slideOut 0.3s ease forwards";
            setTimeout(() => toast.remove(), 300);
        }, duration);
    }
}

// conId -> the risk level last notified about. In memory on purpose: after a
// restart Dad gets one fresh summary of what's currently at risk, then only
// changes (a contract newly near the strike, or crossing into the money).
const notifiedRisk = new Map();
const RISK_RANK = { near: 1, itm: 2 };

function notifyAssignmentRisk(data) {
    const worsened = [];
    Object.entries(data.options_by_symbol || {}).forEach(([symbol, opts]) => {
        opts.forEach(o => {
            if (!o.conId) return;
            const levels = [o.expiring && o.itm ? "itm" : null, o.assignment_risk,
                o.exdiv_risk === "likely" ? "itm" : (o.exdiv_risk ? "near" : null)];
            const level = levels.reduce((best, l) => (RISK_RANK[l] || 0) > (RISK_RANK[best] || 0) ? l : best, null);
            const prev = notifiedRisk.get(o.conId);
            if (level && (RISK_RANK[level] || 0) > (RISK_RANK[prev] || 0)) {
                worsened.push({ symbol, o, level });
            }
            if (level) notifiedRisk.set(o.conId, level); else notifiedRisk.delete(o.conId);
        });
    });
    if (worsened.length === 0) return;
    const lines = worsened.map(({ symbol, o, level }) => o.exdiv_risk && !o.assignment_risk && !o.expiring
        ? "<b>" + escapeHtml(symbol) + "</b> " + escapeHtml(contractLabel(o)) + " — ex-dividend " + escapeHtml(shortDate(o.exdiv_date)) +
          ", early assignment " + (o.exdiv_risk === "likely" ? "LIKELY" : "possible")
        : "<b>" + escapeHtml(symbol) + "</b> " + escapeHtml(contractLabel(o)) + " — " +
        (level === "itm" ? "IN THE MONEY by " + Math.abs(o.cushion_pct || 0).toFixed(1) + "%"
                         : "only " + Math.abs(o.cushion_pct || 0).toFixed(1) + "% from the strike") + ", " +
        (o.dte <= 0 ? "expires today" : o.dte + "d left"));
    const anyItm = worsened.some(w => w.level === "itm");
    showToast("Assignment risk:<br>" + lines.join("<br>"), anyItm ? "error" : "info", 0, "assignment");
}

function updateMarketStatus() {
    const now = new Date();
    const eastern = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
    const day = eastern.getDay();
    const hours = eastern.getHours();
    const minutes = eastern.getMinutes();
    const totalMinutes = hours * 60 + minutes;
    const marketOpen = 570; // 9:30 AM
    const marketClose = 960; // 4:00 PM
    
    const statusEl = document.getElementById("marketStatus");
    const countdownEl = document.getElementById("marketCountdown");
    const textEl = statusEl.querySelector(".status-text");
    
    const isWeekend = day === 0 || day === 6;
    const clockOpen = !isWeekend && totalMinutes >= marketOpen && totalMinutes < marketClose;
    // IBKR's own trading calendar knows holidays and half days; the clock doesn't.
    const fresh = cachedData && cachedData.freshness;
    const ibkrSaysClosed = clockOpen && fresh && fresh.market_open_source === "ibkr" && fresh.market_open === false;
    const isOpen = clockOpen && !ibkrSaysClosed;

    statusEl.classList.remove("open", "closed");
    statusEl.classList.add(isOpen ? "open" : "closed");

    if (ibkrSaysClosed) {
        textEl.textContent = "Market Closed";
        countdownEl.textContent = "holiday / early close";
    } else if (isOpen) {
        textEl.textContent = "Market Open";
        const remaining = marketClose - totalMinutes;
        countdownEl.textContent = "Closes in " + Math.floor(remaining / 60) + "h " + (remaining % 60) + "m";
    } else {
        textEl.textContent = "Market Closed";
        let minutesUntilOpen;
        if (isWeekend) {
            minutesUntilOpen = (day === 0 ? 1 : 2) * 24 * 60 + marketOpen - totalMinutes;
        } else if (totalMinutes < marketOpen) {
            minutesUntilOpen = marketOpen - totalMinutes;
        } else {
            minutesUntilOpen = 1440 - totalMinutes + marketOpen;
        }
        const hoursUntil = Math.floor(minutesUntilOpen / 60);
        countdownEl.textContent = hoursUntil > 24 
            ? "Opens in " + Math.floor(hoursUntil / 24) + "d " + (hoursUntil % 24) + "h"
            : "Opens in " + hoursUntil + "h " + (minutesUntilOpen % 60) + "m";
    }
}

function toggleDarkMode() {
    const html = document.documentElement;
    const isDark = html.getAttribute("data-theme") === "dark";
    html.setAttribute("data-theme", isDark ? "light" : "dark");
    document.getElementById("darkModeToggle").innerHTML = isDark ? '<i class="fas fa-moon"></i>' : '<i class="fas fa-sun"></i>';
    savePreferences({ darkMode: !isDark });
    showToast((isDark ? "Light" : "Dark") + " mode enabled", "info", 1500);
}

function toggleCompactView() {
    const isCompact = document.body.classList.toggle("compact");
    savePreferences({ compactView: isCompact });
    showToast((isCompact ? "Compact" : "Normal") + " view enabled", "info", 1500);
}

function toggleSection(section) {
    const el = document.getElementById(section + "-section");
    el.classList.toggle("collapsed");
    const prefs = loadPreferences();
    const collapsed = prefs.collapsedSections || [];
    if (el.classList.contains("collapsed")) {
        if (!collapsed.includes(section)) collapsed.push(section);
    } else {
        const idx = collapsed.indexOf(section);
        if (idx > -1) collapsed.splice(idx, 1);
    }
    savePreferences({ collapsedSections: collapsed });
}

function openShortcutsModal() {
    document.getElementById("shortcuts-modal").classList.add("active");
}

function closeShortcutsModal() {
    document.getElementById("shortcuts-modal").classList.remove("active");
}

function closeWhatsNewModal() {
    document.getElementById("whatsnew-modal").classList.remove("active");
}

// Shown once, the first launch after an update (the backend clears it when read).
async function showWhatsNew() {
    try {
        const data = await (await fetch("/api/whats-new")).json();
        if (!data.releases || data.releases.length === 0) return;
        document.getElementById("whatsnew-title").textContent = "Updated to v" + data.version + " — what’s new";
        document.getElementById("whatsnew-body").innerHTML = data.releases.map(r =>
            (data.releases.length > 1 ? '<h4>v' + escapeHtml(r.version) + '</h4>' : '') +
            '<ul>' + r.notes.map(n => '<li>' + escapeHtml(n) + '</li>').join("") + '</ul>').join("");
        document.getElementById("whatsnew-modal").classList.add("active");
    } catch (e) {
        log("Could not load what's new: " + e);
    }
}

function openDiagnosticsModal() {
    document.getElementById("diagnostics-modal").classList.add("active");
    loadDiagnostics();
}

function closeDiagnosticsModal() {
    document.getElementById("diagnostics-modal").classList.remove("active");
}

let columnsModalSection = null;

function openColumnsModal(section) {
    columnsModalSection = section;
    renderColumnsModalBody(section);
    document.getElementById("columns-modal").classList.add("active");
}

function closeColumnsModal() {
    document.getElementById("columns-modal").classList.remove("active");
    columnsModalSection = null;
    // Reflect any hide/show/reorder/width changes immediately rather than
    // waiting for the next auto-refresh tick.
    if (cachedData) updateTables();
}

function renderColumnsModalBody(section) {
    const config = getColumnConfig(section);
    const rows = ["underlying", ...config.order];

    const body = document.getElementById("columns-body");
    body.innerHTML = "";
    rows.forEach((key, idx) => {
        const def = COLUMN_DEFS_BY_KEY[key];
        if (!def) return;
        const pinned = key === "underlying";
        const rowEl = document.createElement("div");
        rowEl.className = "columns-row" + (pinned ? " pinned" : "");

        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = !config.hidden.includes(key);
        checkbox.disabled = pinned;
        checkbox.addEventListener("change", () => {
            const hidden = config.hidden.filter(k => k !== key);
            if (!checkbox.checked) hidden.push(key);
            saveColumnConfig(section, { hidden });
            renderColumnsModalBody(section);
        });

        const name = document.createElement("span");
        name.className = "col-name th-help";
        name.dataset.help = def.key;
        name.dataset.helpTitle = def.label;
        name.textContent = def.label + (pinned ? " (always shown)" : "");

        const width = document.createElement("input");
        width.type = "number";
        width.className = "col-width";
        width.min = 50;
        width.step = 10;
        width.title = "Width (px)";
        width.value = config.widths[key] || defaultWidthFor(key);
        width.addEventListener("change", () => {
            const val = Math.max(50, parseInt(width.value) || defaultWidthFor(key));
            const current = getColumnConfig(section);
            saveColumnConfig(section, { widths: { ...current.widths, [key]: val } });
        });

        rowEl.appendChild(checkbox);
        rowEl.appendChild(name);
        if (!pinned) {
            const reorder = document.createElement("div");
            reorder.className = "col-reorder";
            const upBtn = document.createElement("button");
            upBtn.type = "button";
            upBtn.innerHTML = '<i class="fas fa-arrow-up"></i>';
            upBtn.disabled = idx <= 1;
            upBtn.addEventListener("click", () => moveColumn(section, key, -1));
            const downBtn = document.createElement("button");
            downBtn.type = "button";
            downBtn.innerHTML = '<i class="fas fa-arrow-down"></i>';
            downBtn.disabled = idx === rows.length - 1;
            downBtn.addEventListener("click", () => moveColumn(section, key, 1));
            reorder.appendChild(upBtn);
            reorder.appendChild(downBtn);
            rowEl.appendChild(reorder);
        }
        rowEl.appendChild(width);
        body.appendChild(rowEl);
    });
}

function moveColumn(section, key, delta) {
    const config = getColumnConfig(section);
    const order = config.order.slice();
    const idx = order.indexOf(key);
    const newIdx = idx + delta;
    if (idx === -1 || newIdx < 0 || newIdx >= order.length) return;
    [order[idx], order[newIdx]] = [order[newIdx], order[idx]];
    saveColumnConfig(section, { order });
    renderColumnsModalBody(section);
}

function resetColumnsToDefault() {
    if (!columnsModalSection) return;
    resetColumnConfig(columnsModalSection);
    renderColumnsModalBody(columnsModalSection);
}

function escapeHtml(s) {
    if (s === null || s === undefined) return "";
    return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"})[c]);
}

async function loadDiagnostics() {
    const body = document.getElementById("diagnostics-body");
    body.innerHTML = '<div class="diagnostics-loading"><i class="fas fa-circle-notch fa-spin"></i> Running probe...</div>';
    try {
        const response = await fetch("/api/diagnostics");
        const data = await response.json();
        renderDiagnostics(data);
    } catch (err) {
        body.innerHTML = '<div class="diagnostics-loading">Could not load diagnostics: ' + escapeHtml(err.message) + '</div>';
    }
}

function renderDiagnostics(data) {
    const body = document.getElementById("diagnostics-body");
    const verdict = data.verdict || "unknown";
    const userMsg = data.user_message || "";
    const breaker = data.breaker || {};
    const cache = data.cache || {};
    const lastSuccess = data.last_success || {};
    const endpoints = data.endpoints || [];

    const endpointRows = endpoints.map(ep => {
        const status = ep.reachable
            ? '<span class="diag-status-pill up">OPEN</span>'
            : '<span class="diag-status-pill down">CLOSED</span>';
        const err = ep.error ? escapeHtml(ep.error) : "";
        return '<tr>' +
            '<td>' + escapeHtml(ep.label) + '</td>' +
            '<td>' + escapeHtml(ep.host) + ':' + escapeHtml(ep.port) + '</td>' +
            '<td>' + status + '</td>' +
            '<td>' + escapeHtml(ep.latency_ms) + ' ms</td>' +
            '<td>' + err + '</td>' +
            '</tr>';
    }).join("");

    const breakerLine = breaker.open
        ? 'OPEN — retry in ' + (breaker.retry_in_seconds || 0) + 's (' + (breaker.consecutive_failures || 0) + ' consecutive failures)'
        : 'closed (' + (breaker.consecutive_failures || 0) + ' recent failures)';

    const lastSuccessLine = lastSuccess.timestamp
        ? (lastSuccess.label || "?") + ' — ' + (lastSuccess.age || "")
        : 'never this session';

    body.innerHTML =
        '<div class="diag-section">' +
            '<div class="diag-verdict ' + escapeHtml(verdict) + '">' +
                '<span class="diag-verdict-label">' + escapeHtml(verdict.replace(/_/g, " ").toUpperCase()) + '</span>' +
                escapeHtml(userMsg) +
            '</div>' +
        '</div>' +
        '<div class="diag-section">' +
            '<h4>IBKR Endpoints</h4>' +
            '<table class="diag-table">' +
                '<thead><tr><th>Label</th><th>Address</th><th>Status</th><th>Latency</th><th>Error</th></tr></thead>' +
                '<tbody>' + endpointRows + '</tbody>' +
            '</table>' +
        '</div>' +
        '<div class="diag-section">' +
            '<h4>State</h4>' +
            '<div class="diag-meta-grid">' +
                '<div><div class="diag-meta-label">Circuit Breaker</div><div class="diag-meta-value">' + escapeHtml(breakerLine) + '</div></div>' +
                '<div><div class="diag-meta-label">Last Successful Connect</div><div class="diag-meta-value">' + escapeHtml(lastSuccessLine) + '</div></div>' +
                '<div><div class="diag-meta-label">Cache</div><div class="diag-meta-value">' + escapeHtml(cache.symbols || 0) + ' symbols, ' + escapeHtml(cache.age || "n/a") + '</div></div>' +
                '<div><div class="diag-meta-label">Client ID</div><div class="diag-meta-value">' + escapeHtml(data.client_id) + '</div></div>' +
                '<div style="grid-column:1/-1"><div class="diag-meta-label">Platform</div><div class="diag-meta-value">' + escapeHtml(data.platform) + ' — App v' + escapeHtml(data.app_version) + '</div></div>' +
            '</div>' +
        '</div>';
}

// Quote cells so a comma inside a value can't shift every column after it.
function csvCell(v) {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// Every export goes through here. `name` is one of the backend's CSV_EXPORTS;
// `rows` is an array of arrays. The backend writes the file (the app window
// blocks browser downloads) into Downloads and opens the folder on it.
async function saveCsv(name, rows) {
    const csv = rows.map(r => r.map(csvCell).join(",")).join("\n") + "\n";
    try {
        const response = await fetch("/api/export/csv/" + name, {
            method: "POST", headers: { "Content-Type": "text/csv" }, body: csv });
        const result = await response.json();
        if (!result.success) throw new Error(result.error || "unknown error");
        showToast("Saved to " + escapeHtml(result.path), "success", 10000, "always");
    } catch (err) {
        showToast("Export failed: " + escapeHtml(err.message), "error", 0, "always");
    }
}

function exportToCSV() {
    if (!cachedData) {
        showToast("No data to export", "error", 3000, "errors");
        return;
    }
    // Exports whatever columns are currently visible/ordered on the
    // Positions table, so hiding/reordering columns there also reshapes CSVs.
    const cols = visibleColumnsForSection("positions");
    const rows = [cols.map(c => c.label)];
    cachedData.positions.forEach(row => {
        const { source } = getSourceInfo(row, "positions");
        rows.push(cols.map(c => {
            if (c.key === "data_source") return SOURCE_LABELS[source] || source;
            const val = row[c.rowIndex.positions];
            if (c.key === "daily_change_pct" && typeof val === "number") return (val * 100).toFixed(2) + "%";
            return typeof val === "number" ? val.toFixed(2) : val;
        }));
    });
    // Option positions go below the stock rows, as their own block.
    rows.push([]);
    if (!cachedData.portfolio || !cachedData.portfolio.has_options_data) {
        rows.push(["Option positions only come from IBKR, which was not connected when this was exported."]);
    } else if (Object.keys(optionsBySymbol).length === 0) {
        rows.push(["No option positions."]);
    } else {
        optionCsvRows(optionsBySymbol).forEach(r => rows.push(r));
    }
    saveCsv("positions", rows);
}

// Shared by every tab (tranches.js/income.js load after this file).
function fmtMoney(v, signed, digits) {
    if (v === null || v === undefined) return "—";
    const n = Number(v);
    const d = digits === undefined ? 2 : digits;
    const sign = signed && n > 0 ? "+" : "";
    return sign + "$" + n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

function formatNumber(value, key) {
    if (value === "" || value === null || value === undefined) return "";
    const num = parseFloat(value);
    if (isNaN(num)) return value;
    switch (key) {
        case "current_price":
        case "last_price":
        case "open":
        case "avg_price":
            return "$" + num.toFixed(2);
        case "daily_change_dollar":
        case "ogap":
            return (num >= 0 ? "+" : "") + "$" + num.toFixed(2);
        case "daily_change_pct":
            return (num >= 0 ? "+" : "") + (num * 100).toFixed(2) + "%";
        default:
            return num.toLocaleString();
    }
}

function createSymbolLink(symbol) {
    const a = document.createElement("a");
    a.href = "https://www.tradingview.com/symbols/" + symbol + "/";
    a.target = "_blank";
    a.className = "symbol-link";
    a.innerHTML = symbol + ' <i class="fas fa-external-link-alt external-icon"></i>';
    return a;
}

// Ticker links are handed to the backend, which opens the real browser.
// Left to the webview, a target="_blank" link behaves differently per
// platform build; the href stays as a fallback if the request fails.
document.addEventListener("click", (e) => {
    const link = e.target.closest("a.symbol-link");
    if (!link) return;
    e.preventDefault();
    fetch("/api/open-url", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: link.href }),
    }).then(r => r.json()).then(r => { if (!r.success) throw new Error(r.error); })
      .catch(() => window.open(link.href, "_blank"));
});

function getSourceInfo(row, section) {
    // Extract source and data_age from the row based on section type
    // positions: source at [13], data_age at [14]
    // incomplete: source at [9], data_age at [10]
    // watchlist: source at [7], data_age at [8]
    let source = "ibkr", dataAge = "";
    if (section === "positions") {
        source = row[13] || "ibkr";
        dataAge = row[14] || "";
    } else if (section === "incomplete") {
        source = row[9] || "ibkr";
        dataAge = row[10] || "";
    } else if (section === "watchlist") {
        source = row[7] || "ibkr";
        dataAge = row[8] || "";
    }
    return { source, dataAge };
}

function createSourceDot(source, dataAge) {
    const dot = document.createElement("span");
    dot.className = "source-dot " + source;
    
    const sourceLabels = {
        ibkr: "IBKR Live",
        yahoo: "Yahoo Finance",
        cboe: "Cboe (delayed)",
        cached: "Cached Data",
        unavailable: "Unavailable"
    };
    
    const tooltip = document.createElement("span");
    tooltip.className = "price-tooltip";
    let tooltipHtml = '<div class="tooltip-source">' + (sourceLabels[source] || source) + '</div>';
    if (dataAge) {
        tooltipHtml += '<div class="tooltip-age">' + dataAge + '</div>';
    }
    tooltip.innerHTML = tooltipHtml;
    dot.appendChild(tooltip);
    
    return dot;
}

function createTable(data, section) {
    const config = getColumnConfig(section);
    const visibleCols = visibleColumnsForSection(section, config);

    const table = document.createElement("table");
    table.classList.add("data-table");
    table.dataset.section = section;

    const colgroup = document.createElement("colgroup");
    visibleCols.forEach(colDef => {
        const col = document.createElement("col");
        const width = config.widths[colDef.key] || defaultWidthFor(colDef.key);
        col.style.width = width + "px";
        colgroup.appendChild(col);
    });
    table.appendChild(colgroup);

    const thead = document.createElement("thead");
    const headerRow = document.createElement("tr");
    visibleCols.forEach(colDef => {
        const th = document.createElement("th");
        const label = document.createElement("span");
        label.className = "th-help";
        label.dataset.help = colDef.key;
        label.textContent = colDef.label;
        th.appendChild(label);
        th.dataset.colKey = colDef.key;
        th.classList.add("sortable");
        th.addEventListener("click", (e) => {
            if (e.target.closest(".th-resize-handle")) return;
            sortTable(table, section, th.cellIndex, colDef.key);
        });
        const handle = document.createElement("span");
        handle.className = "th-resize-handle";
        handle.title = "Drag to resize";
        handle.addEventListener("mousedown", (e) => startColumnResize(e, section, colDef.key, table));
        handle.addEventListener("click", (e) => e.stopPropagation());
        th.appendChild(handle);
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    data.sort((a, b) => a[0].toString().toLowerCase().localeCompare(b[0].toString().toLowerCase()));

    data.forEach(row => {
        const tr = document.createElement("tr");
        const { source, dataAge } = getSourceInfo(row, section);

        visibleCols.forEach(colDef => {
            const td = document.createElement("td");

            if (colDef.key === "data_source") {
                td.textContent = SOURCE_LABELS[source] || source;
                tr.appendChild(td);
                return;
            }

            const cell = row[colDef.rowIndex[section]];

            if (colDef.key === "underlying") {
                td.appendChild(createSymbolLink(cell));
            } else if (typeof cell === "number") {
                if (colDef.key === "current_price") {
                    // Add source indicator dot for Current Price column
                    const wrapper = document.createElement("span");
                    wrapper.className = "price-cell";
                    if (source === "cached") wrapper.classList.add("price-stale");

                    const priceText = document.createElement("span");
                    priceText.textContent = formatNumber(cell, colDef.key);
                    wrapper.appendChild(priceText);

                    // Only show dot when source is not IBKR (non-live data)
                    if (source !== "ibkr") {
                        wrapper.appendChild(createSourceDot(source, dataAge));
                    }

                    td.appendChild(wrapper);

                    const change = rowValue(row, "daily_change_dollar", section);
                    if (change > 0) td.classList.add("positive");
                    if (change < 0) td.classList.add("negative");
                } else {
                    td.textContent = formatNumber(cell, colDef.key);
                    if (["daily_change_dollar", "daily_change_pct", "ogap"].includes(colDef.key)) {
                        if (cell > 0) td.classList.add("positive");
                        if (cell < 0) td.classList.add("negative");
                    } else if (colDef.key === "shares" && cell === 0) {
                        td.classList.add("zero-shares");
                    } else if (colDef.key === "np" && cell > 0) {
                        td.classList.add("naked-puts");
                    } else if (colDef.key === "cc" && cell > 0) {
                        td.classList.add("covered-calls");
                    } else if (colDef.key === "uc" && cell > 0) {
                        td.classList.add("uncovered-calls");
                    } else if (colDef.key === "shares_available") {
                        if (cell > 0) td.classList.add("shares-available");
                        if (cell < 0) td.classList.add("shares-negative");
                    }
                }
            } else {
                td.textContent = cell;
            }
            tr.appendChild(td);
        });
        tbody.appendChild(tr);

        // Expandable option rows under positions that have option contracts
        if (section === "positions") {
            const symbol = row[0];
            const opts = optionsBySymbol[symbol];
            if (opts && opts.length > 0) {
                tr.classList.add("has-options");
                tr.dataset.symbol = symbol;
                const firstTd = tr.querySelector("td:first-child");
                const badge = document.createElement("span");
                badge.className = "opt-count-badge";
                badge.textContent = opts.length;
                badge.title = opts.length + " option contract(s) — click to expand";
                firstTd.appendChild(badge);

                // Surface a buyback opportunity without needing to expand the
                // row first -- previously only visible inside the option
                // sub-table.
                if (opts.some(o => o.buyback_target_hit)) {
                    const buybackBadge = document.createElement("span");
                    buybackBadge.className = "buyback-badge collapsed-hint";
                    buybackBadge.textContent = "BUYBACK";
                    buybackBadge.title = "At least one option here has hit its buyback threshold";
                    firstTd.appendChild(buybackBadge);
                }

                // Expiry-day shorts get their own badge on every such symbol --
                // red if any is in the money (assignment risk), neutral if all
                // are out of the money and should just expire.
                const expiring = opts.filter(o => o.expiring && (o.position || 0) < 0);
                if (expiring.length > 0) {
                    const anyItm = expiring.some(o => o.itm === true);
                    const unknown = expiring.some(o => o.itm === null || o.itm === undefined);
                    const expBadge = document.createElement("span");
                    expBadge.className = "expiry-badge collapsed-hint " + (anyItm ? "itm" : (unknown ? "unknown" : "otm"));
                    expBadge.textContent = anyItm ? "EXPIRES · ITM" : "EXPIRES TODAY";
                    expBadge.title = expiring.map(expiryDescription).join("\n");
                    firstTd.appendChild(expBadge);
                }

                // Assignment risk before expiry day (expiry day is covered
                // by the badge above).
                const atRisk = opts.filter(o => o.assignment_risk && !o.expiring);
                if (atRisk.length > 0) {
                    const itm = atRisk.filter(o => o.assignment_risk === "itm");
                    const soonest = Math.min(...atRisk.map(o => o.dte));
                    const riskBadge = document.createElement("span");
                    riskBadge.className = "expiry-badge collapsed-hint " + (itm.length ? "itm" : "near");
                    riskBadge.textContent = (itm.length ? "ITM" : "NEAR") + " · " + soonest + "d";
                    riskBadge.title = atRisk.map(riskDescription).join("\n");
                    firstTd.appendChild(riskBadge);
                }

                const exdiv = opts.filter(o => o.exdiv_risk);
                if (exdiv.length > 0) {
                    const likely = exdiv.some(o => o.exdiv_risk === "likely");
                    const divBadge = document.createElement("span");
                    divBadge.className = "expiry-badge collapsed-hint " + (likely ? "itm" : "near");
                    divBadge.textContent = "EX-DIV · " + shortDate(exdiv[0].exdiv_date);
                    divBadge.title = exdiv.map(exdivDescription).join("\n");
                    firstTd.appendChild(divBadge);
                }

                const earnings = opts.filter(o => o.earnings_date);
                if (earnings.length > 0) {
                    const earnBadge = document.createElement("span");
                    earnBadge.className = "expiry-badge collapsed-hint near";
                    earnBadge.textContent = "EARNINGS · " + shortDate(earnings[0].earnings_date);
                    earnBadge.title = earnings.map(earningsDescription).join("\n");
                    firstTd.appendChild(earnBadge);
                }

                const belowCost = opts.filter(o => o.basis_flag);
                if (belowCost.length > 0) {
                    const costBadge = document.createElement("span");
                    const loss = belowCost.some(o => o.basis_flag === "loss");
                    costBadge.className = "expiry-badge collapsed-hint " + (loss ? "itm" : "near");
                    costBadge.textContent = "BELOW COST";
                    costBadge.title = belowCost.map(basisDescription).join("\n");
                    firstTd.appendChild(costBadge);
                }

                const symOrders = ordersBySymbol[symbol] || [];
                if (symOrders.length > 0) {
                    const orderBadge = document.createElement("span");
                    const staged = symOrders.some(o => !o.transmitted);
                    orderBadge.className = "order-badge collapsed-hint" + (staged ? " staged" : "");
                    orderBadge.textContent = staged ? "STAGED" : "ORDER";
                    orderBadge.title = symOrders.map(orderDescription).join("\n");
                    firstTd.appendChild(orderBadge);
                }

                const expander = document.createElement("i");
                expander.className = "fas fa-chevron-right opt-expander";
                firstTd.appendChild(expander);

                const detail = buildOptionDetailRow(symbol, opts, visibleCols.length);
                const startOpen = expandedOptionSymbols.has(symbol);
                detail.style.display = startOpen ? "" : "none";
                tr.classList.toggle("expanded", startOpen);
                tbody.appendChild(detail);

                firstTd.style.cursor = "pointer";
                firstTd.addEventListener("click", (e) => {
                    if (e.target.closest("a")) return; // symbol link still works
                    setOptionRowExpanded(symbol, detail.style.display === "none");
                });
            }
        }
    });
    table.appendChild(tbody);
    applySort(table, section);
    return table;
}

function startColumnResize(e, section, key, table) {
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget;
    const th = handle.closest("th");
    const colIndex = th.cellIndex;
    const col = table.querySelector("colgroup").children[colIndex];
    const startX = e.clientX;
    const startWidth = col.getBoundingClientRect().width;
    handle.classList.add("active");
    th.classList.add("resizing");

    function onMove(ev) {
        const newWidth = Math.max(50, Math.round(startWidth + (ev.clientX - startX)));
        col.style.width = newWidth + "px";
    }
    function onUp() {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        handle.classList.remove("active");
        th.classList.remove("resizing");
        const finalWidth = Math.max(50, Math.round(col.getBoundingClientRect().width));
        const current = getColumnConfig(section);
        saveColumnConfig(section, { widths: { ...current.widths, [key]: finalWidth } });
    }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
}

// Shown (with a trailing *) when an option's mark isn't a live bid/ask
// price -- see option_mark() in ibkr_manager.py.
const MARK_SOURCE_NOTES = {
    ask: "No bid for this contract — showing the ask, which is what it would cost to buy back.",
    last: "No live bid/ask — showing the last trade.",
    prev_close: "No live quote — showing the previous close, which may be stale.",
};

function expiryDescription(o) {
    const kind = o.right === "P" ? "put" : "call";
    const head = Math.abs(o.position || 0) + "× $" + Number(o.strike || 0).toFixed(2) + " " + kind +
        (o.dte < 0 ? " is past expiry and hasn't cleared yet" : " expires today");
    if (o.itm === null || o.itm === undefined) return head + " — stock price unavailable, check moneyness manually.";
    const dist = Math.abs(o.cushion_pct || 0).toFixed(1) + "%";
    const und = o.und_price ? " (stock $" + Number(o.und_price).toFixed(2) + ")" : "";
    return o.itm
        ? head + " — IN THE MONEY by " + dist + und + ". Likely assignment unless closed or rolled."
        : head + " — out of the money by " + dist + und + ". On track to expire worthless.";
}

function setOptionRowExpanded(symbol, open) {
    if (open) expandedOptionSymbols.add(symbol); else expandedOptionSymbols.delete(symbol);
    const tr = document.querySelector('#positions-table tr.has-options[data-symbol="' + CSS.escape(symbol) + '"]');
    const detail = document.querySelector('#positions-table tr.option-detail[data-parent="' + CSS.escape(symbol) + '"]');
    if (!tr || !detail) return;
    detail.style.display = open ? "" : "none";
    tr.classList.toggle("expanded", open);
}

function shortDate(iso) {
    if (!iso) return "?";
    const d = new Date(iso + "T12:00:00");
    return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

function exdivDescription(o) {
    const ext = (o.extrinsic === null || o.extrinsic === undefined) ? "unknown" : "$" + Number(o.extrinsic).toFixed(2);
    const head = contractLabel(o) + ": ex-dividend " + shortDate(o.exdiv_date) + " ($" + Number(o.exdiv_amount).toFixed(2) + "/share). ";
    return o.exdiv_risk === "likely"
        ? head + "Time value left is only " + ext + " — less than the dividend, so early assignment the day before is LIKELY (shares called away, dividend lost)."
        : head + "It's in the money, so early assignment is possible; time value left (" + ext + ") is more than the dividend, which makes it less likely.";
}

function earningsDescription(o) {
    return contractLabel(o) + ": the company reports earnings " + shortDate(o.earnings_date) +
        (o.earnings_estimate ? " (estimated date, not confirmed yet)" : "") +
        ", before this option expires. Earnings can move the stock sharply either way." +
        " Dates come from Yahoo — a missing badge does not prove there is no report.";
}

function orderContract(o) {
    if (o.sec_type !== "OPT") return o.symbol;
    return o.symbol + " $" + Number(o.strike || 0).toFixed(2) + " " + (o.right === "P" ? "put" : "call") + " " + (o.expiry || "");
}

function orderDescription(o) {
    const qty = Number(o.quantity || 0);
    const price = o.limit_price !== null && o.limit_price !== undefined ? " @ $" + Number(o.limit_price).toFixed(2) : "";
    return o.action + " " + qty + " " + orderContract(o) + " " + (o.order_type || "") + price +
        (o.filled ? " (" + Number(o.filled) + " filled)" : "") +
        (o.transmitted ? " — " + o.status : " — STAGED in TWS, not sent: review and Transmit there");
}

function contractLabel(o) {
    return Math.abs(o.position || 0) + "× $" + Number(o.strike || 0).toFixed(2) + " " +
        (o.right === "P" ? "put" : "call") + " " + (o.expiry || "");
}

function riskDescription(o) {
    const dist = Math.abs(o.cushion_pct || 0).toFixed(1) + "%";
    const und = o.und_price ? " (stock $" + Number(o.und_price).toFixed(2) + ")" : "";
    return contractLabel(o) + ", " + o.dte + "d left — " + (o.assignment_risk === "itm"
        ? "IN THE MONEY by " + dist + und + ". Assignment likely if it stays there; consider closing or rolling."
        : "only " + dist + " from the strike" + und + ". Could go in the money before expiry.");
}

function basisDescription(o) {
    const ref = "$" + Number(o.basis_ref || 0).toFixed(2);
    const head = contractLabel(o) + ": if assigned, shares go at $" + Number(o.strike || 0).toFixed(2) + " — ";
    if (o.basis_flag === "loss") return head + "below the covered lot's net cost of " + ref + " even after all premium. A real loss.";
    if (o.basis_flag === "stock_loss") return head + "below the lot's purchase price of " + ref + ", but premium collected on it covers the gap.";
    return head + "below the average cost of " + ref + " (no tranche data for this call — check the Tranches tab after the next trade import).";
}

// Shown (with a trailing *) when greeks weren't sent by IBKR -- see greeks.py.
const IV_SOURCE_NOTES = {
    last_known: "using the last IV IBKR reported for this contract",
    implied: "using a volatility implied from the Mark",
};

function greeksNote(o) {
    return "IBKR sent no greeks for this contract (normal outside market hours), so the app calculated them (Black-Scholes, " +
        (IV_SOURCE_NOTES[o.iv_source] || "at expiry — delta is just in/out of the money") + "). Close enough to judge risk; not IBKR's number.";
}

// The option sub-table's columns, in order: header label, help key, and the
// plain value the CSV export writes. The on-screen cells are built by hand in
// buildOptionDetailRow, so its <td> order has to change with this list.
const optNum = (v, digits, suffix) => (v === null || v === undefined) ? "" : Number(v).toFixed(digits) + (suffix || "");
const OPTION_COLS = [
    { label: "Contract", help: "opt.contract", csv: o => (o.right === "P" ? "PUT" : "CALL") },
    { label: "Pos", help: "opt.pos", csv: o => o.position },
    { label: "Strike", help: "opt.strike", csv: o => optNum(o.strike, 2) },
    { label: "Expiry", help: "opt.expiry", csv: o => o.expiry },
    { label: "DTE", help: "opt.dte", csv: o => o.dte },
    { label: "Delta", help: "opt.delta", csv: o => optNum(o.delta, 2) },
    { label: "Theta", help: "opt.theta", csv: o => optNum(o.theta, 2) },
    { label: "IV", help: "opt.iv", csv: o => (o.iv ? optNum(o.iv * 100, 0, "%") : "") },
    { label: "Entry", help: "opt.entry", csv: o => optNum(o.entry_price, 2) },
    { label: "Mark", help: "opt.mark", csv: o => optNum(o.mark, 2) },
    { label: "Prem. Left", help: "opt.prem_left", csv: o => optNum(o.premium_remaining_pct, 0, "%") },
    { label: "P&L", help: "opt.pl", csv: o => optNum(o.unrealized_pl, 2) },
    { label: "Yield", help: "opt.yield", csv: o => optNum(o.yield_ann, 1, "%") },
    { label: "Yield Left", help: "opt.yield_left", csv: o => optNum(o.yield_left_ann, 1, "%") },
];

// One CSV row per contract. Notes carries what the screen marks with a *
// (a number that is not IBKR's live one), so the file can't be misread.
function optionCsvRows(bySymbol) {
    const rows = [["Underlying"].concat(OPTION_COLS.map(c => c.label), ["Notes"])];
    Object.keys(bySymbol).sort().forEach(symbol => bySymbol[symbol].forEach(o => {
        const notes = [];
        if (o.greeks_source === "calc") notes.push("Delta/Theta/IV calculated by the app, not IBKR's");
        if (o.mark === null || o.mark === undefined) notes.push("No quote from IBKR");
        else if (MARK_SOURCE_NOTES[o.mark_source]) notes.push("Mark: " + MARK_SOURCE_NOTES[o.mark_source]);
        if (o.yield_ann !== null && o.yield_ann !== undefined && o.open_date_source === "first_seen") {
            notes.push("Yield uses " + o.open_date + " (when the app first saw it) as the open date");
        }
        rows.push([symbol].concat(OPTION_COLS.map(c => c.csv(o)), [notes.join("; ")]));
    }));
    return rows;
}

function buildOptionDetailRow(symbol, opts, colspan) {
    const tr = document.createElement("tr");
    tr.className = "option-detail";
    tr.dataset.parent = symbol;
    const td = document.createElement("td");
    td.colSpan = colspan;

    let html = '<table class="option-subtable"><thead><tr>' +
        OPTION_COLS.map(c => helpTh(c.label, c.help)).join("") +
        '<th></th></tr></thead><tbody>';
    opts.forEach(o => {
        const short = (o.position || 0) < 0;
        const posClass = short ? "short-pos" : "long-pos";
        const premLeft = (o.premium_remaining_pct === null || o.premium_remaining_pct === undefined)
            ? "—" : o.premium_remaining_pct.toFixed(0) + "%";
        const fmt = (v, digits) => (v === null || v === undefined) ? "—" : Number(v).toFixed(digits);
        const rowClass = o.buyback_target_hit ? "buyback-hit"
            : (o.expiring && short ? (o.itm ? "expiring-itm" : "expiring") : "");
        const markCell = (o.mark === null || o.mark === undefined)
            ? '<span title="No quote from IBKR for this contract">—</span>'
            : (MARK_SOURCE_NOTES[o.mark_source]
                ? '<span class="mark-fallback" title="' + escapeHtml(MARK_SOURCE_NOTES[o.mark_source]) + '">$' + fmt(o.mark, 2) + '*</span>'
                : '$' + fmt(o.mark, 2));
        const flags = [];
        if (o.buyback_target_hit) {
            flags.push('<span class="buyback-badge">BUYBACK TARGET</span>');
        } else if (o.expiring && short) {
            const cls = o.itm ? "itm" : (o.itm === false ? "otm" : "unknown");
            const label = o.itm ? "EXPIRES · ITM" : (o.itm === false ? "EXPIRES · OTM" : "EXPIRES TODAY");
            flags.push('<span class="expiry-badge ' + cls + '" title="' + escapeHtml(expiryDescription(o)) + '">' + label + '</span>');
        }
        if (o.assignment_risk && !o.expiring) {
            flags.push('<span class="expiry-badge ' + (o.assignment_risk === "itm" ? "itm" : "near") + '" title="' +
                escapeHtml(riskDescription(o)) + '">' + (o.assignment_risk === "itm" ? "ITM" : "NEAR STRIKE") + '</span>');
        }
        if (o.basis_flag) {
            flags.push('<span class="expiry-badge ' + (o.basis_flag === "loss" ? "itm" : "near") + '" title="' +
                escapeHtml(basisDescription(o)) + '">BELOW COST</span>');
        }
        if (o.exdiv_risk) {
            flags.push('<span class="expiry-badge ' + (o.exdiv_risk === "likely" ? "itm" : "near") + '" title="' +
                escapeHtml(exdivDescription(o)) + '">EX-DIV ' + escapeHtml(shortDate(o.exdiv_date)) + '</span>');
        }
        if (o.earnings_date) {
            flags.push('<span class="expiry-badge near" title="' + escapeHtml(earningsDescription(o)) +
                '">EARNINGS ' + escapeHtml(shortDate(o.earnings_date)) + '</span>');
        }
        const working = o.working_orders || [];
        working.forEach(w => {
            flags.push('<span class="order-badge' + (w.transmitted ? "" : " staged") + '" title="' + escapeHtml(orderDescription(w)) + '">' +
                (w.transmitted ? escapeHtml(w.action + " " + Number(w.quantity) + (w.limit_price ? " @ " + Number(w.limit_price).toFixed(2) : "")) : "STAGED IN TWS") +
                '</span>');
        });
        if (working.length === 0 && o.conId && (o.position || 0) !== 0) {
            const risky = o.assignment_risk || o.exdiv_risk || o.buyback_target_hit || (o.expiring && o.itm);
            flags.push('<button type="button" class="stage-btn' + (risky ? " emphasis" : "") + '" data-conid="' + escapeHtml(o.conId) +
                '" title="Put a ' + (short ? "buy" : "sell") + '-to-close limit order for all ' + Math.abs(o.position) +
                ' contracts into TWS WITHOUT sending it. Review the price in TWS and click Transmit there (or delete it).">' +
                '<i class="fas fa-arrow-up-right-from-square"></i> Close in TWS</button>');
        }
        const calc = o.greeks_source === "calc";
        const greek = (v, digits) => (v === null || v === undefined) ? "—"
            : (calc ? '<span class="mark-fallback" title="' + escapeHtml(greeksNote(o)) + '">' + Number(v).toFixed(digits) + '*</span>'
                    : Number(v).toFixed(digits));
        const ivText = o.iv ? (o.iv * 100).toFixed(0) + "%" : "—";
        const ivCell = (o.iv && calc) ? '<span class="mark-fallback" title="' + escapeHtml(greeksNote(o)) + '">' + ivText + '*</span>' : ivText;
        const plCell = (o.unrealized_pl === null || o.unrealized_pl === undefined) ? "—"
            : '<span class="' + (o.unrealized_pl >= 0 ? "positive" : "negative") + '">' + fmtMoney(o.unrealized_pl, true, 0) + '</span>';
        const pct = v => (v === null || v === undefined) ? "—" : Number(v).toFixed(1) + "%";
        const yieldCell = (o.yield_ann !== null && o.yield_ann !== undefined && o.open_date_source === "first_seen")
            ? '<span class="mark-fallback" title="Open date not in the imported trade history yet — using ' +
              escapeHtml(o.open_date) + ', when this app first saw the position.">' + pct(o.yield_ann) + '*</span>'
            : pct(o.yield_ann);
        html += '<tr class="' + rowClass + '">' +
            '<td>' + escapeHtml((o.right === "P" ? "PUT" : "CALL")) + '</td>' +
            '<td class="' + posClass + '">' + escapeHtml(o.position) + '</td>' +
            '<td>$' + fmt(o.strike, 2) + '</td>' +
            '<td>' + escapeHtml(o.expiry || "—") + '</td>' +
            '<td>' + escapeHtml(o.dte !== null && o.dte !== undefined ? o.dte + "d" : "—") + '</td>' +
            '<td>' + greek(o.delta, 2) + '</td>' +
            '<td>' + greek(o.theta, 2) + '</td>' +
            '<td>' + ivCell + '</td>' +
            '<td>$' + fmt(o.entry_price, 2) + '</td>' +
            '<td>' + markCell + '</td>' +
            '<td>' + premLeft + '</td>' +
            '<td>' + plCell + '</td>' +
            '<td>' + yieldCell + '</td>' +
            '<td>' + pct(o.yield_left_ann) + '</td>' +
            '<td class="opt-flags">' + flags.join(" ") + '</td>' +
            '</tr>';
    });
    html += '</tbody></table>';
    td.innerHTML = html;
    tr.appendChild(td);
    return tr;
}

function sortTable(table, section, colIndex, key) {
    const current = currentSort[section];
    let dir = "asc";
    if (current && current.key === key) {
        dir = current.direction === "asc" ? "desc" : "asc";
    }
    currentSort[section] = { key, direction: dir };
    doSort(table, colIndex, key, dir);
}

// Re-applies whatever sort is already active for this section -- called after
// every createTable() rebuild (including periodic auto-refresh) so a chosen
// sort order survives instead of silently reverting to alphabetical.
function applySort(table, section) {
    const sort = currentSort[section];
    if (!sort) return;
    const th = Array.from(table.querySelectorAll("th")).find(t => t.dataset.colKey === sort.key);
    if (!th) return; // column got hidden since the sort was chosen
    doSort(table, th.cellIndex, sort.key, sort.direction);
}

function doSort(table, colIndex, key, dir) {
    const tbody = table.querySelector("tbody");
    // Direct children only -- querySelectorAll("tr:not(.option-detail)") would
    // also match rows *inside* the nested option-subtable (a plain <tr> with
    // no class), tearing them out of their own table and into this one.
    const topLevelRows = Array.from(tbody.children);
    const rows = topLevelRows.filter(tr => !tr.classList.contains("option-detail"));
    const details = {};
    topLevelRows.filter(tr => tr.classList.contains("option-detail")).forEach(d => {
        details[d.dataset.parent] = d;
    });

    table.querySelectorAll("th").forEach(h => h.classList.remove("asc", "desc"));
    const th = table.querySelector('th[data-col-key="' + key + '"]');
    if (th) th.classList.add(dir);

    rows.sort((a, b) => {
        const aVal = getCellValue(a, colIndex);
        const bVal = getCellValue(b, colIndex);
        if (isNaN(parseFloat(aVal)) || isNaN(parseFloat(bVal))) {
            return dir === "asc" ? aVal.localeCompare(bVal) : bVal.localeCompare(aVal);
        }
        return dir === "asc" ? parseFloat(aVal) - parseFloat(bVal) : parseFloat(bVal) - parseFloat(aVal);
    });

    rows.forEach(row => {
        tbody.appendChild(row);
        const detail = row.dataset.symbol && details[row.dataset.symbol];
        if (detail) tbody.appendChild(detail);
    });
}

function getCellValue(row, index) {
    const cell = row.querySelector("td:nth-child(" + (index + 1) + ")");
    return cell ? cell.textContent.trim().replace(/[$%+,]/g, "") : "";
}

function filterTables(searchText) {
    document.querySelectorAll("#tab-positions table:not(.option-subtable)").forEach(table => {
        const tbody = table.querySelector("tbody");
        if (!tbody) return;
        // Direct children only -- querySelectorAll("tbody tr:not(.option-detail)")
        // would also reach rows inside the nested option-subtable and filter
        // those independently by symbol text, which is wrong.
        const rows = Array.from(tbody.children).filter(tr => !tr.classList.contains("option-detail"));
        let hasVisible = false;

        rows.forEach(row => {
            const symbol = row.querySelector("td:first-child")?.textContent || "";
            if (symbol.match(new RegExp(searchText, "i"))) {
                row.classList.remove("hidden");
                hasVisible = true;
            } else {
                row.classList.add("hidden");
            }
            const detail = row.dataset.symbol
                ? table.querySelector('tr.option-detail[data-parent="' + row.dataset.symbol + '"]')
                : null;
            if (detail) detail.classList.toggle("hidden", row.classList.contains("hidden"));
        });
        
        let noResults = table.parentElement.querySelector(".no-results");
        if (hasVisible || rows.length === 0) {
            if (noResults) noResults.style.display = "none";
        } else {
            if (!noResults) {
                noResults = document.createElement("div");
                noResults.className = "no-results";
                noResults.textContent = "No matching symbols found";
                table.parentElement.appendChild(noResults);
            }
            noResults.style.display = "block";
        }
    });
}

function clearSearch() {
    const input = document.getElementById("searchInput");
    input.value = "";
    filterTables("");
    input.focus();
}

function updateSummaryStats(data) {
    document.getElementById("statPositions").textContent = data.positions.length;
    document.getElementById("statWatchlist").textContent = data.watchlist.length;
    
    let gainers = 0, losers = 0, dailyPL = 0;
    data.positions.forEach(pos => {
        const change = pos[4];
        if (change > 0) gainers++;
        if (change < 0) losers++;
        dailyPL += change * pos[1];
    });
    
    document.getElementById("statGainers").textContent = gainers;
    document.getElementById("statLosers").textContent = losers;
    
    const plEl = document.getElementById("statDailyPL");
    plEl.textContent = (dailyPL >= 0 ? "+" : "") + "$" + dailyPL.toFixed(2);
    plEl.className = "stat-value " + (dailyPL >= 0 ? "positive" : "negative");
}

function renderActivity(data) {
    const el = document.getElementById("activity-table");
    const countEl = document.getElementById("activity-count");
    if (data.fallback || (data.open_orders === undefined && data.fills_today === undefined)) {
        el.innerHTML = '<div class="no-results">Orders and fills come straight from TWS — shown once IBKR is connected.</div>';
        countEl.textContent = "–";
        return;
    }
    const orders = data.open_orders, fills = data.fills_today;
    countEl.textContent = (orders || []).length + (fills || []).length;
    let html = '<div class="activity-grid"><div><h3 class="activity-title">Working orders</h3>';
    if (orders === null) {
        html += '<div class="no-results small">Couldn’t read orders from TWS on this refresh.</div>';
    } else if (orders.length === 0) {
        html += '<div class="no-results small">No working orders.</div>';
    } else {
        html += '<table class="activity-table"><thead><tr><th>Contract</th><th>Side</th><th>Qty</th><th>Type</th><th>Limit</th><th>Status</th></tr></thead><tbody>' +
            orders.map(o => '<tr' + (o.transmitted ? '' : ' class="staged-row"') + '>' +
                '<td>' + escapeHtml(orderContract(o)) + '</td>' +
                '<td class="' + (o.action === "BUY" ? "long-pos" : "short-pos") + '">' + escapeHtml(o.action) + '</td>' +
                '<td>' + escapeHtml(Number(o.filled || 0) ? Number(o.filled) + "/" + Number(o.quantity) : Number(o.quantity)) + '</td>' +
                '<td>' + escapeHtml((o.order_type || "") + " " + (o.tif || "")) + '</td>' +
                '<td>' + (o.limit_price !== null && o.limit_price !== undefined ? fmtMoney(o.limit_price) : "—") + '</td>' +
                '<td>' + (o.transmitted ? escapeHtml(o.status) : '<span class="order-badge staged" title="Sitting in TWS unsent — review and click Transmit there, or delete it">STAGED · NOT SENT</span>') + '</td>' +
                '</tr>').join("") + '</tbody></table>';
    }
    html += '</div><div><h3 class="activity-title">Fills today</h3>';
    if (fills === null) {
        html += '<div class="no-results small">Couldn’t read today’s fills from TWS on this refresh.</div>';
    } else if (fills.length === 0) {
        html += '<div class="no-results small">No fills yet today.</div>';
    } else {
        html += '<table class="activity-table"><thead><tr><th>Time</th><th>Contract</th><th>Side</th><th>Qty</th><th>Price</th><th>Comm.</th><th>Realized</th></tr></thead><tbody>' +
            fills.map(f => '<tr>' +
                '<td>' + escapeHtml(f.time ? new Date(f.time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "—") + '</td>' +
                '<td>' + escapeHtml(orderContract(f)) + '</td>' +
                '<td class="' + (f.side === "BUY" ? "long-pos" : "short-pos") + '">' + escapeHtml(f.side) + '</td>' +
                '<td>' + escapeHtml(Number(f.quantity)) + '</td>' +
                '<td>' + fmtMoney(f.price) + '</td>' +
                '<td>' + (f.commission !== null && f.commission !== undefined ? fmtMoney(-Math.abs(f.commission)) : "—") + '</td>' +
                '<td>' + (f.realized_pl === null || f.realized_pl === undefined ? "—"
                    : '<span class="' + (f.realized_pl >= 0 ? "positive" : "negative") + '">' + fmtMoney(f.realized_pl, true) + '</span>') + '</td>' +
                '</tr>').join("") + '</tbody></table>';
    }
    html += '</div></div>';
    el.innerHTML = html;
}

// Loud warning when the numbers on screen may not be current. Two separate
// failure modes: (1) the backend says IBKR prices stopped ticking during
// market hours even though the socket is "connected"; (2) this page itself
// hasn't completed a refresh in a while (hung request, refresh turned off).
function updateFreshnessBanner() {
    const existing = document.getElementById("staleBanner");
    const data = cachedData;
    const fresh = data && data.freshness;
    const marketOpen = fresh ? fresh.market_open : false;
    const refreshSecs = parseInt(document.getElementById("refreshRate").value) || 0;
    const sinceUpdate = lastSuccessfulUpdate ? (Date.now() - lastSuccessfulUpdate) / 1000 : null;
    const allowed = refreshSecs > 0 ? Math.max(150, refreshSecs * 3) : 300;
    const mins = s => Math.max(1, Math.round(s / 60)) + " min";

    let message = null;
    if (fresh && fresh.stale) {
        message = fresh.tick_age_seconds === null || fresh.tick_age_seconds === undefined
            ? "Prices may be FROZEN: IBKR hasn’t sent any price updates while the market is open. Check TWS before trading off these numbers."
            : "Prices may be FROZEN: no price update from IBKR in " + mins(fresh.tick_age_seconds) + " while the market is open. Check TWS before trading off these numbers.";
    } else if (marketOpen && sinceUpdate !== null && sinceUpdate > allowed) {
        message = "Last successful update was " + mins(sinceUpdate) + " ago" +
            (refreshSecs > 0 ? " — refreshes are failing." : " — auto-refresh is off.") + " These numbers may be out of date.";
    }
    document.getElementById("lastUpdate").classList.toggle("stale", !!message);
    if (!message) { if (existing) existing.remove(); return; }
    const banner = existing || document.createElement("div");
    banner.id = "staleBanner";
    banner.className = "stale-banner";
    banner.innerHTML = '<i class="fas fa-triangle-exclamation"></i> <span></span> <button type="button" class="fallback-why-link">Refresh now</button>';
    banner.querySelector("span").textContent = message;
    banner.querySelector("button").onclick = () => updateTables();
    if (!existing) {
        const header = document.querySelector(".header");
        header.parentElement.insertBefore(banner, header.nextSibling);
    }
}

async function stageCloseOrder(btn) {
    const conid = btn.dataset.conid;
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Staging…';
    try {
        const response = await fetch("/api/orders/stage-close", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ conId: conid }),
        });
        const result = await response.json();
        if (!result.ok) throw new Error(result.error || "TWS refused the order");
        showToast("Staged in TWS (not sent): " + escapeHtml(result.description) +
            "<br>Review the price in TWS’s Orders panel and click Transmit — or delete it.", "success", 0, "actions");
        btn.innerHTML = '<i class="fas fa-check"></i> Staged';
        setTimeout(updateTables, 800);
    } catch (e) {
        showToast("Couldn’t stage the order: " + escapeHtml(e.message), "error", 0, "errors");
        btn.disabled = false;
        btn.innerHTML = '<i class="fas fa-arrow-up-right-from-square"></i> Close in TWS';
    }
}

// Put exposure = what it would cost to buy the shares if every written put
// were assigned at once, against the account's cash.
function updatePortfolioCards(portfolio) {
    const expEl = document.getElementById("statPutExposure");
    const expSub = document.getElementById("statPutExposureSub");
    const expCard = document.getElementById("statPutExposureCard");
    const weekEl = document.getElementById("statExpiring");
    const weekSub = document.getElementById("statExpiringSub");
    const weekCard = document.getElementById("statExpiringCard");
    if (!portfolio || !portfolio.has_options_data) {
        expEl.textContent = "--"; expSub.textContent = "needs IBKR"; expEl.className = "stat-value";
        weekEl.textContent = "--"; weekSub.textContent = "needs IBKR"; weekEl.className = "stat-value";
        expCard.title = weekCard.title = "Option positions only come from IBKR — shown once it's connected.";
        return;
    }
    expEl.textContent = fmtMoney(portfolio.put_exposure, false, 0);
    const pct = portfolio.put_exposure_pct_of_cash;
    if (pct === null || pct === undefined) {
        expSub.textContent = portfolio.cash === null || portfolio.cash === undefined ? "cash unavailable" : "no cash";
        expEl.className = "stat-value";
    } else {
        expSub.textContent = pct.toFixed(0) + "% of " + fmtMoney(portfolio.cash, false, 0) + " cash";
        expEl.className = "stat-value " + (pct > 100 ? "negative" : "");
    }
    expCard.title = "Sum of strike × 100 × contracts across every written put — the cash needed if all were assigned." +
        (portfolio.cash !== null && portfolio.cash !== undefined ? "\nCash (IBKR TotalCashValue): " + fmtMoney(portfolio.cash, false, 0) : "") +
        (portfolio.available_funds !== null && portfolio.available_funds !== undefined ? "\nAvailable funds: " + fmtMoney(portfolio.available_funds, false, 0) : "") +
        (portfolio.net_liquidation !== null && portfolio.net_liquidation !== undefined ? "\nNet liquidation: " + fmtMoney(portfolio.net_liquidation, false, 0) : "");

    const week = portfolio.expiring_week || { contracts: 0, itm: 0, items: [] };
    weekEl.textContent = week.contracts;
    weekEl.className = "stat-value " + (week.itm > 0 ? "negative" : "");
    weekSub.textContent = week.contracts === 0 ? "nothing through Fri"
        : (week.itm > 0 ? week.itm + " ITM" : "all OTM") + (week.at_risk > week.itm ? " · " + (week.at_risk - week.itm) + " near" : "");
    weekCard.title = week.items.length === 0
        ? "No written options expire through " + portfolio.expiring_week_through + "."
        : "Written options expiring through " + portfolio.expiring_week_through + " — click to expand them:\n" +
          week.items.map(i => i.symbol + " " + Math.abs(i.position) + "× $" + Number(i.strike).toFixed(2) + " " +
              (i.right === "P" ? "put" : "call") + " · " + i.dte + "d · " +
              (i.itm === null || i.itm === undefined ? "?" : (i.itm ? "ITM " : "OTM ") + Math.abs(i.cushion_pct || 0).toFixed(1) + "%")).join("\n");
    weekCard.dataset.symbols = JSON.stringify([...new Set(week.items.map(i => i.symbol))]);
}

function expandExpiringThisWeek() {
    let symbols = [];
    try { symbols = JSON.parse(document.getElementById("statExpiringCard").dataset.symbols || "[]"); } catch (e) {}
    if (symbols.length === 0) return;
    switchTab("positions");
    if (document.getElementById("positions-section").classList.contains("collapsed")) toggleSection("positions");
    symbols.forEach(sym => setOptionRowExpanded(sym, true));
    const first = document.querySelector('#positions-table tr.has-options[data-symbol="' + CSS.escape(symbols[0]) + '"]');
    if (first) first.scrollIntoView({ behavior: "smooth", block: "center" });
}

const RISK_LABELS = {
    expiring_itm: ["EXPIRES · ITM", "itm"], itm: ["ITM", "itm"], near: ["NEAR STRIKE", "near"],
    exdiv_likely: ["EX-DIV LIKELY", "itm"], exdiv_possible: ["EX-DIV", "near"],
    below_cost: ["BELOW COST", "itm"], earnings: ["EARNINGS", "near"],
};

function goalRow(label, amount, goal) {
    const pct = goal > 0 ? Math.min(100, Math.max(0, Math.round(100 * amount / goal))) : null;
    return '<div class="brief-goal"><div class="row"><span>' + label + '</span><b class="' +
        (amount >= 0 ? "positive" : "negative") + '">' + fmtMoney(amount, true, 0) + '</b></div>' +
        (pct === null ? '' : '<div class="goal-bar"><div class="goal-bar-fill" style="width:' + pct + '%"></div></div>' +
            '<div class="brief-muted">' + pct + '% of ' + fmtMoney(goal, false, 0) + ' goal</div>') + '</div>';
}

// The pre-market glance: everything here is also somewhere else in the app
// (badges, cards, Income tab); this just puts it on one screen.
function renderBrief(data) {
    const el = document.getElementById("brief-content");
    const brief = data.brief;
    if (!brief) { el.innerHTML = '<div class="no-results">Not available on this refresh.</div>'; return; }
    const hasOptions = data.portfolio && data.portfolio.has_options_data;
    const needsIbkr = '<div class="brief-muted">Option positions only come from IBKR — shown once it’s connected.</div>';
    const MAX = 6;

    const week = (data.portfolio && data.portfolio.expiring_week) || { contracts: 0, itm: 0, at_risk: 0 };
    let expiring = needsIbkr;
    if (hasOptions) {
        expiring = '<div class="brief-big' + (week.itm > 0 ? " negative" : "") + '">' + week.contracts +
            ' contract' + (week.contracts === 1 ? "" : "s") + '</div><div class="brief-sub">' +
            (week.contracts === 0 ? "Nothing expires by then."
                : (week.itm > 0 ? week.itm + " in the money" : "all out of the money") +
                  (week.at_risk > week.itm ? ", " + (week.at_risk - week.itm) + " near the strike" : "") +
                  ' — <a class="brief-link" data-action="expiring">show them</a>') + '</div>';
    }

    let risks = needsIbkr;
    if (hasOptions) {
        risks = brief.risks.length === 0
            ? '<div class="brief-sub">Nothing flagged on any written option.</div>'
            : '<ul class="brief-list">' + brief.risks.slice(0, MAX).map(r =>
                '<li class="clickable" data-symbol="' + escapeHtml(r.symbol) + '" title="Click to open this position"><b>' +
                escapeHtml(r.symbol) + '</b> ' + escapeHtml(contractLabel(r)) + ' ' +
                r.kinds.map(k => '<span class="expiry-badge ' + RISK_LABELS[k][1] + '">' + RISK_LABELS[k][0] +
                    (k === "earnings" ? " " + escapeHtml(shortDate(r.earnings_date)) : "") +
                    (k.startsWith("exdiv") ? " " + escapeHtml(shortDate(r.exdiv_date)) : "") + '</span>').join(" ") +
                '<span class="muted">' + (r.dte === null || r.dte === undefined ? "" : (r.dte <= 0 ? "today" : r.dte + "d left")) + '</span></li>').join("") +
              '</ul>' + (brief.risks.length > MAX ? '<div class="brief-more">+' + (brief.risks.length - MAX) + ' more — look for badges in Positions below.</div>' : '');
    }

    const dated = [
        ...brief.exdiv.map(d => ({ ...d, text: "ex-dividend" + (d.amount ? " $" + Number(d.amount).toFixed(2) + "/sh" : "") })),
        ...brief.earnings.map(d => ({ ...d, text: "earnings" + (d.estimate ? " (est.)" : "") })),
    ].sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol));
    const upcoming = dated.length === 0
        ? '<div class="brief-sub">No ex-dividend or earnings dates found in the next ' + brief.lookahead_days + ' days.</div>'
        : '<ul class="brief-list">' + dated.slice(0, MAX + 2).map(d =>
            '<li><b>' + escapeHtml(d.symbol) + '</b> ' + escapeHtml(d.text) + ' <span class="muted">' +
            escapeHtml(shortDate(d.date)) + (d.days === 0 ? " · today" : " · " + d.days + "d") + '</span></li>').join("") + '</ul>' +
          (dated.length > MAX + 2 ? '<div class="brief-more">+' + (dated.length - MAX - 2) + ' more</div>' : '');

    const income = brief.income;
    let premium, changes = "";
    if (!income) {
        premium = '<div class="brief-muted">Couldn’t read the trade history on this refresh.</div>';
    } else if (!income.has_history) {
        premium = '<div class="brief-muted">Needs your IBKR trade history — set it up in Settings.</div>';
    } else {
        premium = goalRow("This week", income.week, income.weekly_goal) + goalRow("This month", income.month, income.monthly_goal);
        const items = income.changes.items;
        changes = '<div class="brief-changes"><h3>Since ' + escapeHtml(shortDate(income.changes.since)) +
            ' <span class="brief-muted" style="text-transform:none;letter-spacing:0">— from the trade history' +
            (income.last_import ? ", last imported " + escapeHtml(income.last_import.replace("T", " ").slice(0, 16)) : "") +
            '. Today’s own trades are in Today’s Activity below.</span></h3>' +
            (items.length === 0 ? '<div class="brief-muted">No trades, assignments or expirations in the imported history for that period.</div>'
                : '<table><tbody>' + items.slice(0, 12).map(i =>
                    '<tr><td>' + escapeHtml(shortDate(i.date)) + '</td><td><b>' + escapeHtml(i.symbol) + '</b></td><td>' +
                    (i.assignment ? '<span class="badge assignment">ASSIGNED</span> ' : '') + escapeHtml(i.label) +
                    ' <span class="brief-muted">' + escapeHtml(Number(i.qty) + (i.kind === "OPEN" || i.kind === "CLOSE" || i.kind === "UNMATCHED_SELL" ? " sh " : "× ") + i.details) + '</span></td>' +
                    '<td class="amount ' + (i.amount >= 0 ? "positive" : "negative") + '">' + fmtMoney(i.amount, true) + '</td></tr>').join("") +
                  '</tbody></table>' + (items.length > 12 ? '<div class="brief-more">+' + (items.length - 12) + ' more</div>' : '')) + '</div>';
    }

    el.innerHTML = '<div class="brief-grid">' +
        '<div class="brief-card"><h3>Expiring through ' + escapeHtml(shortDate(data.portfolio && data.portfolio.expiring_week_through)) + '</h3>' + expiring + '</div>' +
        '<div class="brief-card"><h3>Needs a look</h3>' + risks + '</div>' +
        '<div class="brief-card"><h3>Coming up</h3>' + upcoming + '</div>' +
        '<div class="brief-card"><h3>Premium collected</h3>' + premium + '</div>' +
        '</div>' + changes;
    document.getElementById("brief-count").textContent = hasOptions ? brief.risks.length : "–";
}

function openPositionRow(symbol) {
    if (document.getElementById("positions-section").classList.contains("collapsed")) toggleSection("positions");
    setOptionRowExpanded(symbol, true);
    const row = document.querySelector('#positions-table tr.has-options[data-symbol="' + CSS.escape(symbol) + '"]');
    if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
}

// Capital coming due by expiration date. A rung holding 40%+ of all put
// capital (when there is more than one rung) is marked as crowded.
function renderLadder(data) {
    const el = document.getElementById("ladder-table");
    const countEl = document.getElementById("ladder-count");
    if (!data.portfolio || !data.portfolio.has_options_data) {
        el.innerHTML = '<div class="no-results">Option positions only come from IBKR — shown once it’s connected.</div>';
        countEl.textContent = "–";
        return;
    }
    const ladder = data.ladder || [];
    countEl.textContent = ladder.length;
    if (ladder.length === 0) { el.innerHTML = '<div class="no-results">No written options open.</div>'; return; }
    el.innerHTML = '<table class="ladder-table"><thead><tr>' +
        helpTh("Expires", "ladder.expiry") + helpTh("DTE", "opt.dte") + helpTh("Puts", "ladder.puts") +
        helpTh("Put capital", "ladder.put_capital") + helpTh("Calls", "ladder.calls") +
        helpTh("Call value", "ladder.call_value") + helpTh("ITM", "ladder.itm") + helpTh("Symbols", "ladder.symbols") +
        '</tr></thead><tbody>' + ladder.map(r => {
            const crowded = ladder.length > 1 && r.put_pct >= 40;
            return '<tr' + (crowded ? ' class="crowded"' : '') + '>' +
                '<td>' + escapeHtml(shortDate(r.expiry)) + '</td>' +
                '<td>' + (r.dte === null || r.dte === undefined ? "—" : r.dte + "d") + '</td>' +
                '<td>' + r.put_contracts + '</td>' +
                '<td><span class="ladder-bar' + (crowded ? " crowded" : "") + '"><span style="width:' + Math.min(100, r.put_pct) + '%"></span></span>' +
                    fmtMoney(r.put_capital, false, 0) + ' <span class="brief-muted">' + r.put_pct.toFixed(0) + '%</span>' +
                    (crowded ? ' <span class="badge seeded" title="This one date holds ' + r.put_pct.toFixed(0) + '% of all the cash your written puts could call on">CROWDED</span>' : '') + '</td>' +
                '<td>' + r.call_contracts + '</td>' +
                '<td>' + (r.call_contracts ? fmtMoney(r.call_value, false, 0) : "—") + '</td>' +
                '<td class="' + (r.itm_contracts > 0 ? "negative" : "") + '">' + r.itm_contracts + '</td>' +
                '<td>' + escapeHtml(r.symbols.join(", ")) + '</td></tr>';
        }).join("") + '</tbody></table>';
}

function updateSectionCounts(data) {
    document.getElementById("positions-count").textContent = data.positions.length;
    document.getElementById("incomplete-count").textContent = data.incomplete_lots.length;
    document.getElementById("watchlist-count").textContent = data.watchlist.length;
}

function updateLastUpdateTime() {
    document.getElementById("lastUpdate").innerHTML = '<i class="far fa-clock"></i> <span>Updated at ' + new Date().toLocaleTimeString() + '</span>';
}

function setLoadingState(loading) {
    const icon = document.querySelector(".refresh-icon");
    if (loading) {
        icon.classList.add("refreshing");
    } else {
        icon.classList.remove("refreshing");
    }
}

const SOURCE_LABELS = {
    ibkr: "IBKR", yahoo: "Yahoo Finance", cboe: "Cboe",
    cached: "cached data", unavailable: "unavailable",
};

// Toasts only on an actual IBKR<->fallback transition, not on every poll --
// updateConnectionStatus() already shows the current source persistently.
function notifyDataSourceChange(data) {
    const source = data.connection_source || "ibkr";
    if (lastConnectionSource !== null && lastConnectionSource !== source) {
        if (data.fallback) {
            showToast(data.fallback_message || ("Switched to " + (SOURCE_LABELS[source] || source)),
                "info", 4000, "dataSource");
        } else {
            showToast("Reconnected to IBKR", "success", 3000, "dataSource");
        }
    }
    lastConnectionSource = source;
}

function updateConnectionStatus(data) {
    const statusEl = document.getElementById("connectionStatus");
    const source = data.connection_source || "ibkr";
    
    // Remove any existing fallback banner
    const existingBanner = document.querySelector(".fallback-banner");
    if (existingBanner) existingBanner.remove();
    
    if (data.fallback) {
        // Show fallback banner with a "Why?" link to open diagnostics
        const banner = document.createElement("div");
        banner.className = "fallback-banner";
        const msg = data.fallback_message || "Using fallback data";
        banner.innerHTML = '<i class="fas fa-exclamation-triangle"></i> <span></span> <button type="button" class="fallback-why-link">Why?</button>';
        banner.querySelector("span").textContent = msg;
        banner.querySelector(".fallback-why-link").addEventListener("click", openDiagnosticsModal);
        const header = document.querySelector(".header");
        header.parentElement.insertBefore(banner, header.nextSibling);

        statusEl.classList.remove("connected", "disconnected");
        statusEl.classList.add("fallback", "clickable");
        statusEl.innerHTML = '<i class="fas fa-plug"></i> ' + (source === "yahoo" ? "Yahoo Finance" : "Cached Data");
    } else if (source === "ibkr") {
        statusEl.classList.remove("disconnected", "fallback");
        statusEl.classList.add("connected", "clickable");
        statusEl.innerHTML = '<i class="fas fa-plug"></i> IBKR Connected';
    } else if (source === "yahoo") {
        statusEl.classList.remove("connected", "disconnected");
        statusEl.classList.add("fallback", "clickable");
        statusEl.innerHTML = '<i class="fas fa-plug"></i> Yahoo Finance';
    } else if (source === "cboe") {
        statusEl.classList.remove("connected", "disconnected");
        statusEl.classList.add("fallback", "clickable");
        statusEl.innerHTML = '<i class="fas fa-plug"></i> Cboe';
    } else if (source === "cached") {
        statusEl.classList.remove("connected", "disconnected");
        statusEl.classList.add("fallback", "clickable");
        statusEl.innerHTML = '<i class="fas fa-plug"></i> Cached Data';
    }
}

async function updateTables() {
    log("updateTables called");
    if (isRefreshing) {
        // Don't drop it: a refresh asked for mid-flight (e.g. right after
        // staging an order) must still happen, just once the current one ends.
        log("Already refreshing, queued");
        refreshQueued = true;
        return;
    }
    // The header a tooltip is anchored to gets destroyed by the rebuild below,
    // which would leave the tooltip floating over nothing. It comes straight
    // back on the next mouse move over the new header.
    hideHelpTip();
    
    isRefreshing = true;
    setLoadingState(true);
    log("Starting data fetch...");
    
    try {
        log("Fetching /api/data...");
        const response = await fetch("/api/data");
        log("Response status: " + response.status);
        
        const data = await response.json();
        
        // Handle error responses that may still contain fallback data
        if (!response.ok && !data.fallback) {
            throw new Error(data.error || "Server error");
        }
        
        log("Data received: " + data.positions.length + " positions, " + data.watchlist.length + " watchlist");
        cachedData = data;

        const positionsTable = document.getElementById("positions-table");
        const incompleteTable = document.getElementById("incomplete-table");
        const watchlistTable = document.getElementById("watchlist-table");

        optionsBySymbol = data.options_by_symbol || {};
        ordersBySymbol = {};
        (data.open_orders || []).forEach(o => (ordersBySymbol[o.symbol] = ordersBySymbol[o.symbol] || []).push(o));

        positionsTable.innerHTML = data.positions.length > 0 ? "" : '<div class="no-results">No positions found</div>';
        incompleteTable.innerHTML = data.incomplete_lots.length > 0 ? "" : '<div class="no-results">No incomplete lots</div>';
        watchlistTable.innerHTML = data.watchlist.length > 0 ? "" : '<div class="no-results">No watchlist items</div>';

        if (data.positions.length > 0) positionsTable.appendChild(createTable(data.positions, "positions"));
        if (data.incomplete_lots.length > 0) incompleteTable.appendChild(createTable(data.incomplete_lots, "incomplete"));
        if (data.watchlist.length > 0) watchlistTable.appendChild(createTable(data.watchlist, "watchlist"));
        
        updateLastUpdateTime();
        updateSummaryStats(data);
        updatePortfolioCards(data.portfolio);
        renderActivity(data);
        // Own try/catch: a problem drawing these must not be reported as a
        // connection error or stop the assignment alerts below.
        [renderBrief, renderLadder].forEach(render => {
            try { render(data); } catch (e) { log("Could not draw " + render.name + ": " + e, "error"); }
        });
        lastSuccessfulUpdate = Date.now();
        updateFreshnessBanner();
        updateMarketStatus();
        notifyAssignmentRisk(data);
        updateSectionCounts(data);
        updateConnectionStatus(data);
        
        const searchVal = document.getElementById("searchInput").value;
        if (searchVal) filterTables(searchVal);
        
        notifyDataSourceChange(data);
        if (!data.fallback) {
            showToast("Data refreshed", "success", 1500, "refresh");
        }

    } catch (error) {
        log("Error: " + error.message);
        console.error("Fetch error:", error);
        showToast(error.message, "error", 3000, "errors");
        const csEl = document.getElementById("connectionStatus");
        csEl.classList.remove("connected", "fallback");
        csEl.classList.add("disconnected", "clickable");
        csEl.innerHTML = '<i class="fas fa-plug"></i> Connection Error';
    } finally {
        isRefreshing = false;
        setLoadingState(false);
        if (refreshQueued) {
            refreshQueued = false;
            updateTables();
        }
    }
}

function setRefreshRate(seconds) {
    if (refreshInterval) clearInterval(refreshInterval);
    if (seconds > 0) {
        refreshInterval = setInterval(updateTables, seconds * 1000);
    }
    savePreferences({ refreshRate: seconds });
}

// Keyboard shortcuts
document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") {
        if (e.key === "Escape") {
            if (e.target.id === "trancheSearchInput") {
                clearTrancheSearch();
            } else {
                clearSearch();
            }
            e.target.blur();
        }
        return;
    }
    
    switch (e.key.toLowerCase()) {
        case "r":
            e.preventDefault();
            updateTables();
            break;
        case "/":
            e.preventDefault();
            document.getElementById("searchInput").focus();
            break;
        case "d":
            e.preventDefault();
            toggleDarkMode();
            break;
        case "c":
            e.preventDefault();
            toggleCompactView();
            break;
        case "e":
            e.preventDefault();
            exportToCSV();
            break;
        case "?":
            e.preventDefault();
            openShortcutsModal();
            break;
        case "1":
            switchTab("positions");
            break;
        case "2":
            switchTab("tranches");
            break;
        case "3":
            switchTab("income");
            break;
        case "4":
            switchTab("settings");
            break;
        case "escape":
            closeShortcutsModal();
            closeDiagnosticsModal();
            closeWhatsNewModal();
            break;
    }
});

// ============ Tabs ============
const TAB_LOADERS = {
    tranches: () => typeof loadTranches === "function" && loadTranches(),
    income: () => typeof loadIncome === "function" && loadIncome(),
    settings: () => typeof loadSettings === "function" && loadSettings(),
};

function switchTab(name) {
    document.querySelectorAll(".tab-btn").forEach(btn => {
        btn.classList.toggle("active", btn.dataset.tab === name);
    });
    document.querySelectorAll(".tab-panel").forEach(panel => {
        panel.classList.toggle("active", panel.id === "tab-" + name);
    });
    savePreferences({ activeTab: name });
    // Lazy-load each tab's data on first visit
    if (!loadedTabs[name] && TAB_LOADERS[name]) {
        loadedTabs[name] = true;
        TAB_LOADERS[name]();
    }
}

function initTabs() {
    document.querySelectorAll(".tab-btn").forEach(btn => {
        btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });
    const prefs = loadPreferences();
    if (prefs.activeTab && prefs.activeTab !== "positions") {
        switchTab(prefs.activeTab);
    }
}

// Initialize on DOM ready
document.addEventListener("DOMContentLoaded", () => {
    log("DOM loaded, initializing...");
    
    applyPreferences();
    
    document.getElementById("darkModeToggle").addEventListener("click", toggleDarkMode);
    document.getElementById("compactToggle").addEventListener("click", toggleCompactView);
    document.getElementById("exportBtn").addEventListener("click", exportToCSV);
    document.getElementById("shortcutsBtn").addEventListener("click", openShortcutsModal);
    document.getElementById("refreshButton").addEventListener("click", () => {
        log("Refresh button clicked");
        updateTables();
    });
    document.getElementById("refreshRate").addEventListener("change", (e) => setRefreshRate(parseInt(e.target.value)));
    document.getElementById("searchInput").addEventListener("input", (e) => filterTables(e.target.value));
    document.getElementById("clearSearch").addEventListener("click", clearSearch);
    document.getElementById("shortcuts-modal").addEventListener("click", (e) => {
        if (e.target === document.getElementById("shortcuts-modal")) closeShortcutsModal();
    });
    document.getElementById("connectionStatus").addEventListener("click", openDiagnosticsModal);
    document.getElementById("diagnostics-modal").addEventListener("click", (e) => {
        if (e.target === document.getElementById("diagnostics-modal")) closeDiagnosticsModal();
    });
    document.getElementById("diagnosticsRefreshBtn").addEventListener("click", loadDiagnostics);
    document.getElementById("columns-modal").addEventListener("click", (e) => {
        if (e.target === document.getElementById("columns-modal")) closeColumnsModal();
    });
    document.getElementById("columnsResetBtn").addEventListener("click", resetColumnsToDefault);
    document.getElementById("statExpiringCard").addEventListener("click", expandExpiringThisWeek);
    document.getElementById("brief-content").addEventListener("click", (e) => {
        if (e.target.closest('[data-action="expiring"]')) { expandExpiringThisWeek(); return; }
        const row = e.target.closest("li[data-symbol]");
        if (row) openPositionRow(row.dataset.symbol);
    });
    document.getElementById("whatsnew-modal").addEventListener("click", (e) => {
        if (e.target === document.getElementById("whatsnew-modal")) closeWhatsNewModal();
    });
    document.getElementById("positions-table").addEventListener("click", (e) => {
        const btn = e.target.closest(".stage-btn");
        if (btn) { e.stopPropagation(); stageCloseOrder(btn); }
    });
    setInterval(updateFreshnessBanner, 15000);

    initTabs();

    updateMarketStatus();
    marketStatusInterval = setInterval(updateMarketStatus, 60000);
    
    log("Calling initial updateTables...");
    updateTables();
    
    setRefreshRate(parseInt(document.getElementById("refreshRate").value));
    
    // Update checks are driven by the backend (web.py updater_background),
    // which installs them itself or calls showUpdateNotification().
    showWhatsNew();
});

// Update notification functions
function showUpdateNotification(version, notes) {
    if (document.getElementById("update-banner")) return;
    const banner = document.createElement("div");
    banner.id = "update-banner";
    banner.style.cssText = "position:fixed;top:0;left:0;right:0;background:linear-gradient(135deg,#3b82f6,#8b5cf6);color:white;padding:12px 20px;display:flex;align-items:center;justify-content:center;gap:16px;z-index:10001;font-family:var(--font-sans);box-shadow:0 4px 12px rgba(0,0,0,0.15);";
    banner.innerHTML = '<i class="fas fa-gift" style="font-size:20px"></i><span><strong>Update Available!</strong> Version ' + escapeHtml(version) + ' is ready.</span><button onclick="installUpdate()" style="background:white;color:#3b82f6;border:none;padding:8px 16px;border-radius:6px;font-weight:600;cursor:pointer">Update Now</button><button onclick="dismissUpdate()" style="background:transparent;color:white;border:1px solid rgba(255,255,255,0.5);padding:8px 12px;border-radius:6px;cursor:pointer">Later</button>';
    document.body.prepend(banner);
    document.querySelector(".container").style.marginTop = "60px";
}

function dismissUpdate() {
    const banner = document.getElementById("update-banner");
    if (banner) banner.remove();
    document.querySelector(".container").style.marginTop = "";
}

async function installUpdate() {
    showToast("Downloading update...", "info", 5000);
    try {
        const response = await fetch("/api/update/download");
        const result = await response.json();
        if (result.success) {
            showToast("Installing update... The app will restart.", "success", 10000);
        } else {
            showToast("Update failed: " + result.error, "error");
        }
    } catch (error) {
        showToast("Update failed: " + error.message, "error");
    }
}

// Manual check from Settings. The backend also checks on its own schedule.
async function checkForUpdates() {
    try {
        const response = await fetch("/api/update/check");
        const result = await response.json();
        if (result.available) {
            showUpdateNotification(result.latest_version, result.release_notes || "");
        } else if (result.error) {
            showToast(escapeHtml(result.message || "Couldn’t check for updates."), "error", 5000, "always");
        } else {
            showToast("You’re on the latest version (v" + escapeHtml(result.current_version) + ").", "success", 4000, "always");
        }
    } catch (error) {
        showToast("Couldn’t check for updates: " + escapeHtml(error.message), "error", 5000, "always");
    }
}

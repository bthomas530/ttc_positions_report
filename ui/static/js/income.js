// Income tab: premium collected, realized/unrealized P/L, and outcome
// breakdowns from /api/income

let lastIncome = null;
let incomeYear = null;  // the year picked in the Year summary; kept across refreshes

function currentIncomeYear(data) {
    const years = Object.keys(data.years || {}).sort().reverse();
    if (years.length === 0) return null;
    if (!incomeYear || !data.years[incomeYear]) {
        const now = String(new Date().getFullYear());
        incomeYear = data.years[now] ? now : years[0];
    }
    return incomeYear;
}

const signed = v => '<td class="' + (v >= 0 ? 'positive' : 'negative') + '">' + fmtMoney(v, true) + '</td>';

function yearSummarySection(data) {
    const year = currentIncomeYear(data);
    if (!year) return section('Year summary', 'fa-file-invoice-dollar', '<div class="no-results">No history yet.</div>', true);
    const y = data.years[year];
    const options = Object.keys(data.years).sort().reverse().map(k =>
        '<option value="' + k + '"' + (k === year ? ' selected' : '') + '>' + k + '</option>').join("");
    const row = (r, first) => '<tr' + (first === 'Total' ? ' class="total-row"' : '') + '><td>' + escapeHtml(first) + '</td>' +
        signed(r.premium) + signed(r.realized_pl) + '<td>' + r.lots_closed + '</td>' +
        signed(r.short_term_pl) + signed(r.long_term_pl) + signed(r.unknown_term_pl) +
        '<td>' + (r.wash_flags || '') + '</td></tr>';
    const symbolRows = y.by_symbol.map(r => row(r, r.symbol)).join("") + row(y.totals, 'Total');
    const monthRows = y.by_month.map(m => '<tr><td>' + escapeHtml(m.month) + '</td>' + signed(m.premium) + signed(m.realized_pl) + '</tr>').join("");
    return section('Year summary', 'fa-file-invoice-dollar',
        '<div class="year-toolbar"><label for="incomeYearSelect">Year</label><select id="incomeYearSelect">' + options + '</select>' +
        '<span>“Export year” at the top saves this as a spreadsheet file.</span></div>' +
        '<div class="table-container">' + table([['Symbol', 'income.symbol'], ['Premium', 'income.year_premium'],
            ['Realized P/L', 'income.year_realized'], ['Lots closed', 'income.year_lots'], ['Short-term', 'income.year_short'],
            ['Long-term', 'income.year_long'], ['Term unknown', 'income.year_unknown'], ['Wash flags', 'income.year_wash']],
            symbolRows, '') + '</div>' +
        '<div class="table-container">' + table([['Month', 'income.month'], ['Premium', 'income.year_premium'],
            ['Realized P/L', 'income.year_realized']], monthRows, 'No activity.') + '</div>' +
        '<div class="year-note">Premium and Realized P/L overlap (a closed lot’s premium is in both) — don’t add them together. ' +
        'These are the app’s own bookkeeping to hand the accountant alongside IBKR’s 1099-B, which is the official record.</div>', true);
}

function leaderboardSection(data) {
    const cell = v => v === null || v === undefined ? '<td>—</td>' : signed(v);
    const rows = (data.leaderboard || []).map(r => '<tr><td>' + escapeHtml(r.symbol) + '</td>' +
        cell(r.premium) + cell(r.stock_closed) + cell(r.stock_open) + cell(r.total) +
        '<td>' + (r.avg_capital ? fmtMoney(r.avg_capital, false, 0) : '—') + '</td>' +
        '<td class="' + (r.annualized_pct === null ? '' : (r.annualized_pct >= 0 ? 'positive' : 'negative')) + '">' +
        (r.annualized_pct === null ? '—' : r.annualized_pct.toFixed(1) + '%' + (r.partial ? ' *' : '')) + '</td></tr>').join("");
    return section('Ticker leaderboard', 'fa-ranking-star',
        table([['Symbol', 'income.symbol'], ['Premium', 'income.lb_premium'], ['Closed shares', 'income.lb_stock_closed'],
               ['Open shares', 'income.lb_stock_open'], ['Total', 'income.lb_total'], ['Avg capital', 'income.lb_capital'],
               ['Annualized', 'income.lb_annualized']], rows, 'No history yet.'));
}

function exportIncomeYear() {
    const year = lastIncome && currentIncomeYear(lastIncome);
    if (!year) { showToast("No income history to export", "error", 3000, "errors"); return; }
    const y = lastIncome.years[year];
    const m = v => Number(v).toFixed(2);
    const rows = [["TTC year summary", year], ["Premium and Realized P/L overlap: do not add them together. IBKR 1099-B is the official record."], [],
        ["By symbol"], ["Symbol", "Net premium", "Realized P/L (closed lots)", "Lots closed", "Short-term P/L", "Long-term P/L", "Term unknown P/L", "Possible wash sales"]];
    y.by_symbol.concat([{ ...y.totals, symbol: "TOTAL" }]).forEach(r => rows.push(
        [r.symbol, m(r.premium), m(r.realized_pl), r.lots_closed, m(r.short_term_pl), m(r.long_term_pl), m(r.unknown_term_pl), r.wash_flags]));
    rows.push([], ["By month"], ["Month", "Net premium", "Realized P/L (closed lots)"]);
    y.by_month.forEach(r => rows.push([r.month, m(r.premium), m(r.realized_pl)]));
    saveCsv("income", rows);
}

async function loadIncome() {
    const container = document.getElementById("income-content");
    container.innerHTML = '<div class="skeleton-loader"><div class="skeleton-row"></div><div class="skeleton-row"></div></div>';
    try {
        const response = await fetch("/api/income");
        const data = await response.json();
        if (data.error) throw new Error(data.error);
        lastIncome = data;
        renderIncome(data);
    } catch (err) {
        container.innerHTML = '<div class="empty-state"><i class="fas fa-triangle-exclamation"></i>Could not load income: '
            + escapeHtml(err.message) + '</div>';
    }
}

function renderIncome(data) {
    const container = document.getElementById("income-content");

    if (!data.flex_configured && data.trade_count === 0) {
        container.innerHTML =
            '<div class="empty-state"><i class="fas fa-sack-dollar"></i>' +
            'Income tracking needs your IBKR trade history.<br>' +
            'Set up the one-time Flex Query connection in ' +
            '<a onclick="switchTab(\'settings\')">Settings</a>.</div>';
        return;
    }

    const weekly = data.weekly_premium || [];
    const monthly = data.monthly_premium || [];
    const weeklyGoal = data.weekly_goal || 0;
    const monthlyGoal = data.monthly_goal || 0;

    let cards = '<div class="income-cards">';
    cards += incomeCard('Premium this week', data.this_week || 0, weeklyGoal, data.weekly_streak, 'income.card_week');
    cards += incomeCard('Premium this month', data.this_month || 0, monthlyGoal, data.monthly_streak, 'income.card_month');
    cards += incomeCard('Realized P/L (closed tranches)', data.realized_pl_closed || 0, 0, null, 'income.card_realized');
    cards += incomeCard('Unrealized P/L (open tranches)', data.unrealized_pl_open, 0, null, 'income.card_unrealized');
    cards += '</div>';

    const trendChart = renderTrendChart(weekly, weeklyGoal);

    const weekRows = weekly.slice(0, 12).map(w => {
        const goalMark = weeklyGoal > 0
            ? (w.amount >= weeklyGoal ? ' <i class="fas fa-circle-check positive" title="Goal met"></i>' : '')
            : '';
        return '<tr><td>' + escapeHtml(w.period) + '</td>' +
            '<td class="' + (w.amount >= 0 ? 'positive' : 'negative') + '">' + fmtMoney(w.amount, true) + goalMark + '</td></tr>';
    }).join("");

    const monthRows = monthly.slice(0, 12).map(m => {
        const goalMark = monthlyGoal > 0
            ? (m.amount >= monthlyGoal ? ' <i class="fas fa-circle-check positive" title="Goal met"></i>' : '')
            : '';
        return '<tr><td>' + escapeHtml(m.period) + '</td>' +
            '<td class="' + (m.amount >= 0 ? 'positive' : 'negative') + '">' + fmtMoney(m.amount, true) + goalMark + '</td></tr>';
    }).join("");

    const assignments = (data.assignments || []).slice(-15).reverse().map(a =>
        '<tr><td>' + fmtDate(a.ts) + '</td><td>' + escapeHtml(a.symbol) + '</td>' +
        '<td>' + escapeHtml(a.event_type === 'PUT_ASSIGNED' ? 'Put assigned (shares in)' : 'Called away (shares out)') + '</td>' +
        '<td>' + fmtMoney(a.amount, true) + '</td></tr>'
    ).join("");

    container.innerHTML = cards +
        section('Weekly premium trend', 'fa-chart-column', trendChart || '<div class="no-results">No premium recorded yet.</div>', true) +
        outcomesSection(data.outcomes) +
        yearSummarySection(data) +
        leaderboardSection(data) +
        '<div class="sections-container">' +
        section('Premium by week', 'fa-calendar-week',
            table([['Week', 'income.week'], ['Premium', 'income.premium_period']],
                  weekRows, 'No premium recorded yet.')) +
        section('Premium by month', 'fa-calendar',
            table([['Month', 'income.month'], ['Premium', 'income.premium_period']],
                  monthRows, 'No premium recorded yet.')) +
        section('Recent assignments', 'fa-right-left',
            table([['Date', 'income.assign_date'], ['Symbol', 'income.assign_symbol'],
                   ['What happened', 'income.assign_what'], ['Amount', 'income.assign_amount']],
                  assignments, 'No assignments in the imported history.')) +
        '</div>';
    const select = document.getElementById("incomeYearSelect");
    if (select) select.addEventListener("change", (e) => { incomeYear = e.target.value; renderIncome(data); });
}

function incomeCard(label, amount, goal, streak, helpKey) {
    let goalHtml = '';
    if (goal > 0 && amount !== null && amount !== undefined) {
        const pct = Math.min(100, Math.max(0, Math.round(100 * amount / goal)));
        goalHtml = '<div class="goal-bar"><div class="goal-bar-fill" style="width:' + pct + '%"></div></div>' +
            '<span class="form-hint">' + pct + '% of $' + goal.toFixed(0) + ' goal' +
            (streak ? ' — ' + streak + ' in a row' : '') + '</span>';
    }
    const known = amount !== null && amount !== undefined;
    const cls = !known ? '' : (amount >= 0 ? 'positive' : 'negative');
    return '<div class="income-card"><span class="label">' +
        (helpKey ? helpLabel(label, helpKey) : escapeHtml(label)) + '</span>' +
        '<span class="value ' + cls + '">' + (known ? fmtMoney(amount, true) : '—') + '</span>' + goalHtml + '</div>';
}

// Outcome breakdown: how sold options actually resolved. A quick health
// signal for a wheel strategy -- mostly expiring worthless is the "working
// as intended" case; heavy buyback or assignment volume is worth noticing.
function outcomesSection(outcomes) {
    if (!outcomes) return '';
    const defs = [
        { key: 'expired', label: 'Expired worthless', icon: 'fa-hourglass-end', cls: 'positive', help: 'income.outcome_expired' },
        { key: 'bought_back', label: 'Bought back early', icon: 'fa-rotate-left', cls: 'negative', help: 'income.outcome_bought_back' },
        { key: 'assigned', label: 'Assigned', icon: 'fa-right-left', cls: '', help: 'income.outcome_assigned' },
    ];
    const total = defs.reduce((sum, d) => sum + (outcomes[d.key]?.count || 0), 0);
    if (total === 0) return '';
    const chips = defs.map(d => {
        const o = outcomes[d.key] || { count: 0, amount: 0 };
        return '<div class="outcome-chip">' +
            '<i class="fas ' + d.icon + '"></i>' +
            '<span class="outcome-count">' + o.count + '</span>' +
            '<span class="outcome-label">' + helpLabel(d.label, d.help) + '</span>' +
            '<span class="outcome-amount ' + (o.amount >= 0 ? 'positive' : 'negative') + '">' + fmtMoney(o.amount, true) + '</span>' +
            '</div>';
    }).join("");
    return '<section class="section"><div class="section-header static">' +
        '<h2><i class="fas fa-list-check"></i> How options resolved</h2></div>' +
        '<div class="section-content"><div class="outcomes-row">' + chips + '</div></div></section>';
}

// Small inline SVG bar chart: 12 most recent weeks, oldest-to-newest,
// diverging around a zero baseline, colored by the app's existing
// positive/negative tokens (not a new palette). Hover reveals the exact
// week + amount via a native <title> per bar.
function renderTrendChart(weekly, goal) {
    const weeks = weekly.slice(0, 12).slice().reverse();
    if (weeks.length === 0) return '';

    const width = 720, height = 160, padTop = 12, padBottom = 6, padX = 4;
    const plotH = height - padTop - padBottom;
    const baseline = padTop + plotH / 2;
    const maxAbs = Math.max(1, goal || 0, ...weeks.map(w => Math.abs(w.amount)));
    const barW = (width - padX * 2) / weeks.length;
    const barGap = Math.min(10, barW * 0.3);

    let bars = "";
    weeks.forEach((w, idx) => {
        const x = padX + idx * barW + barGap / 2;
        const w2 = Math.max(1, barW - barGap);
        const h = Math.max(1, Math.abs(w.amount) / maxAbs * (plotH / 2));
        const y = w.amount >= 0 ? baseline - h : baseline;
        const cls = w.amount >= 0 ? "positive" : "negative";
        bars += '<rect class="trend-bar ' + cls + '" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) +
            '" width="' + w2.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="2">' +
            '<title>' + escapeHtml(w.period) + ': ' + fmtMoney(w.amount, true) + '</title>' +
            '</rect>';
    });

    let goalLine = "";
    if (goal > 0) {
        const gy = baseline - (goal / maxAbs) * (plotH / 2);
        goalLine = '<line class="trend-goal-line" x1="' + padX + '" y1="' + gy.toFixed(1) +
            '" x2="' + (width - padX) + '" y2="' + gy.toFixed(1) + '">' +
            '<title>Weekly goal: ' + fmtMoney(goal) + '</title></line>';
    }

    const labels = weeks.map(w => '<span>' + escapeHtml(w.period.replace(/^\d+-/, '')) + '</span>').join("");

    return '<div class="trend-chart-wrap">' +
        '<svg class="trend-chart" viewBox="0 0 ' + width + ' ' + height + '" preserveAspectRatio="none">' +
        '<line class="trend-baseline" x1="0" y1="' + baseline.toFixed(1) + '" x2="' + width + '" y2="' + baseline.toFixed(1) + '"></line>' +
        goalLine + bars +
        '</svg>' +
        '<div class="trend-chart-labels">' + labels + '</div>' +
        '</div>';
}

function section(title, icon, body, noTableWrapper) {
    return '<section class="section"><div class="section-header static">' +
        '<h2><i class="fas ' + icon + '"></i> ' + escapeHtml(title) + '</h2></div>' +
        '<div class="section-content">' + (noTableWrapper ? body : '<div class="table-container">' + body + '</div>') + '</div></section>';
}

function table(headers, rows, emptyMessage) {
    if (!rows) {
        return '<div class="no-results">' + escapeHtml(emptyMessage) + '</div>';
    }
    return '<table><thead><tr>' +
        headers.map(h => helpTh(h[0], h[1], 'style="text-align:left"')).join('') +
        '</tr></thead><tbody>' + rows + '</tbody></table>';
}

document.addEventListener("DOMContentLoaded", () => {
    const btn = document.getElementById("incomeRefreshBtn");
    if (btn) btn.addEventListener("click", loadIncome);
    document.getElementById("incomeExportBtn").addEventListener("click", exportIncomeYear);
});

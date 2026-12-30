// Tranches tab: per-lot wheel tracking rendered from /api/tranches

function fmtDate(iso) {
    if (!iso) return "—";
    try {
        return new Date(iso).toLocaleDateString();
    } catch (e) {
        return iso.split("T")[0];
    }
}

let lastTranches = null;

// Wash-sale dates are date-only strings: shortDate(), not fmtDate() (which
// would read them as UTC midnight and show the day before in US time zones).
function washTip(t) {
    return "Possible wash sale: this lot sold at a loss, and " + t.symbol + " was also bought (or put to you) on " +
        shortDate(t.wash_sale.replacement_date) + ", within 30 days " + t.wash_sale.direction +
        " the sale. If so, the loss can’t be deducted now; it is added to the cost of those other shares instead. " +
        "A heads-up only — IBKR’s 1099-B is the authority.";
}

function exportTranches() {
    if (!lastTranches || !lastTranches.groups || lastTranches.groups.length === 0) {
        showToast("No tranches to export", "error", 3000, "errors");
        return;
    }
    const rows = [["Symbol", "Status", "Opened", "Qty", "Open Price", "Premium", "Net Basis", "Opened By",
                   "Closed", "Close Price", "Closed By", "Realized P/L", "Current Price", "Unrealized P/L",
                   "Term", "Seeded", "Possible Wash Sale"]];
    const day = ts => (ts || "").slice(0, 10);
    const num = v => (typeof v === "number" ? v.toFixed(2) : "");
    lastTranches.groups.forEach(g => g.open.concat(g.closed).forEach(t => rows.push([
        t.symbol, t.status, day(t.opened_ts), t.qty, num(t.open_price), num(t.premium), num(t.net_basis),
        t.open_source, day(t.closed_ts), num(t.close_price), t.close_source || "",
        t.status === "CLOSED" ? num(t.realized_pl) : "", t.status === "CLOSED" ? "" : num(t.current_price),
        t.status === "CLOSED" ? "" : num(t.unrealized_pl), t.term || "", t.inferred ? "yes" : "",
        t.wash_sale ? "replacement " + t.wash_sale.replacement_date : "",
    ])));
    saveCsv("tranches", rows);
}

async function loadTranches() {
    const container = document.getElementById("tranches-content");
    container.innerHTML = '<div class="skeleton-loader"><div class="skeleton-row"></div><div class="skeleton-row"></div></div>';
    try {
        const response = await fetch("/api/tranches");
        const data = await response.json();
        if (data.error) throw new Error(data.error);
        lastTranches = data;
        renderTranches(data);
    } catch (err) {
        container.innerHTML = '<div class="empty-state"><i class="fas fa-triangle-exclamation"></i>Could not load tranches: '
            + escapeHtml(err.message) + '</div>';
    }
}

function renderTranches(data) {
    const container = document.getElementById("tranches-content");

    if (!data.flex_configured && data.trade_count === 0) {
        container.innerHTML =
            '<div class="empty-state"><i class="fas fa-plug-circle-bolt"></i>' +
            'Tranche tracking needs your IBKR trade history.<br>' +
            'Set up the one-time Flex Query connection in ' +
            '<a onclick="switchTab(\'settings\')">Settings</a> — it takes about 5 minutes.</div>';
        return;
    }
    if (!data.groups || data.groups.length === 0) {
        container.innerHTML =
            '<div class="empty-state"><i class="fas fa-layer-group"></i>' +
            'No tranches yet. ' + data.trade_count + ' trades imported — ' +
            'tranches appear once there are stock buys or put assignments in the history.</div>';
        return;
    }

    container.innerHTML = "";
    data.groups.forEach(group => {
        if (group.open.length === 0 && group.closed.length === 0) return;
        const sectionId = "tranche-" + group.symbol;
        // Reuses .section/.section-header/.section-content so expand/collapse
        // (and its persistence in the collapsedSections prefs array) works
        // exactly like the Positions tab, via the existing toggleSection().
        const el = document.createElement("section");
        el.className = "section";
        el.id = sectionId + "-section";
        el.dataset.symbol = group.symbol;

        const openRows = group.open.map(t => {
            const badges = [];
            if (t.lifo_next) badges.push('<span class="badge lifo" title="The most recently opened lot still held for this symbol — sell this one first for LIFO">SELL LIFO NEXT</span>');
            if (t.term === "long") badges.push('<span class="badge term-long" title="Held over 1 year — eligible for long-term capital gains rates">LONG-TERM</span>');
            else if (t.term === "short") badges.push('<span class="badge term-short" title="Held under 1 year — taxed at short-term/ordinary rates">SHORT-TERM</span>');
            if (t.inferred) badges.push('<span class="badge seeded" title="Opened before the imported history; entry price is IBKR’s average cost">SEEDED</span>');
            if (t.open_source === "PUT_ASSIGNMENT") badges.push('<span class="badge assignment">PUT ASSIGNED</span>');
            let coverCell = '—';
            if (t.covering_call) {
                coverCell = '<span class="badge covered">CALL $' + Number(t.covering_call.strike || 0).toFixed(2)
                    + ' ' + escapeHtml(t.covering_call.expiry || '') + '</span>'
                    + ' <span class="badge uncover-warn" title="Selling these shares would leave this written call uncovered"><i class="fas fa-triangle-exclamation"></i> DON’T SELL SHARES</span>';
                if (t.call_basis_flag) {
                    const loss = t.call_basis_flag === "loss";
                    const tip = "If assigned, this lot sells at $" + Number(t.covering_call.strike || 0).toFixed(2) + " — below its " +
                        (loss ? "net basis of $" : "purchase price of $") + Number(t.call_basis_ref || 0).toFixed(2) +
                        (loss ? ", a loss even after premium." : ", but premium collected covers the gap.");
                    coverCell += ' <span class="badge ' + (loss ? "uncover-warn" : "seeded") + '" title="' + escapeHtml(tip) + '">BELOW COST</span>';
                }
            }
            const plClass = (t.unrealized_pl || 0) >= 0 ? "positive" : "negative";
            return '<tr>' +
                '<td>' + fmtDate(t.opened_ts) + ' ' + badges.join(' ') + '</td>' +
                '<td>' + t.qty + '</td>' +
                '<td>' + fmtMoney(t.open_price) + '</td>' +
                '<td>' + fmtMoney(t.premium, true) + '</td>' +
                '<td>' + fmtMoney(t.net_basis) + '</td>' +
                '<td>' + (t.current_price ? fmtMoney(t.current_price) : '—') + '</td>' +
                '<td class="' + plClass + '">' + fmtMoney(t.unrealized_pl, true) + '</td>' +
                '<td>' + coverCell + '</td>' +
                '</tr>';
        }).join("");

        const closedRows = group.closed.map(t => {
            const plClass = (t.realized_pl || 0) >= 0 ? "positive" : "negative";
            let how = t.close_source === "CALL_ASSIGNMENT"
                ? '<span class="badge assignment">CALLED AWAY</span>' : 'sold';
            if (t.wash_sale) how += ' <span class="badge wash" title="' + escapeHtml(washTip(t)) + '">WASH SALE?</span>';
            return '<tr>' +
                '<td>' + fmtDate(t.opened_ts) + '</td>' +
                '<td>' + t.qty + '</td>' +
                '<td>' + fmtMoney(t.open_price) + '</td>' +
                '<td>' + fmtMoney(t.premium, true) + '</td>' +
                '<td>' + fmtDate(t.closed_ts) + '</td>' +
                '<td>' + fmtMoney(t.close_price) + '</td>' +
                '<td>' + how + '</td>' +
                '<td class="' + plClass + '">' + fmtMoney(t.realized_pl, true) + '</td>' +
                '</tr>';
        }).join("");

        let html =
            '<div class="section-header" onclick="toggleSection(\'' + sectionId + '\')">' +
                '<h2>' + escapeHtml(group.symbol) +
                    (group.wash_window ? ' <span class="badge wash" title="' + escapeHtml(
                        "A lot of " + group.symbol + " was sold at a loss on " + shortDate(group.wash_window.loss_date) +
                        ". Buying it again, or being assigned on a put, on or before " + shortDate(group.wash_window.until) +
                        " could make that a wash sale (the loss can’t be deducted now). A heads-up only.") +
                        '">WASH WINDOW TO ' + escapeHtml(shortDate(group.wash_window.until)) + '</span>' : '') + '</h2>' +
                '<div class="section-controls">' +
                    '<div class="tranche-group-stats">' +
                        '<span>Open: <b>' + group.open_shares + ' sh</b></span>' +
                        '<span>Premium: <b>' + fmtMoney(group.total_premium, true) + '</b></span>' +
                        '<span>Realized: <b>' + fmtMoney(group.realized_pl, true) + '</b></span>' +
                    '</div>' +
                    '<i class="fas fa-chevron-down section-toggle"></i>' +
                '</div>' +
            '</div>' +
            '<div class="section-content">';

        if (group.open.length > 0) {
            html += '<div class="table-container"><table class="tranche-table">' +
                '<thead><tr>' +
                helpTh("Opened", "tranche.opened") + helpTh("Qty", "tranche.qty") +
                helpTh("Open Price", "tranche.open_price") + helpTh("Premium", "tranche.premium") +
                helpTh("Net Basis", "tranche.net_basis") + helpTh("Current", "tranche.current") +
                helpTh("Unrealized P/L", "tranche.unrealized") +
                helpTh("Covering Call", "tranche.covering_call") + '</tr></thead>' +
                '<tbody>' + openRows + '</tbody></table></div>';
        }
        if (group.closed.length > 0) {
            html += '<div class="tranche-closed-toggle"><i class="fas fa-chevron-right"></i> ' +
                group.closed.length + ' closed tranche(s) — click to show</div>' +
                '<div class="table-container closed-tranches" style="display:none">' +
                '<table class="tranche-table">' +
                '<thead><tr>' +
                helpTh("Opened", "tranche.opened") + helpTh("Qty", "tranche.qty") +
                helpTh("Open Price", "tranche.open_price") + helpTh("Premium", "tranche.premium") +
                helpTh("Closed", "tranche.closed") + helpTh("Close Price", "tranche.close_price") +
                helpTh("How", "tranche.how") + helpTh("Realized P/L", "tranche.realized") +
                '</tr></thead>' +
                '<tbody>' + closedRows + '</tbody></table></div>';
        }
        html += '</div>'; // .section-content

        el.innerHTML = html;
        const toggle = el.querySelector(".tranche-closed-toggle");
        if (toggle) {
            toggle.addEventListener("click", () => {
                const panel = el.querySelector(".closed-tranches");
                const shown = panel.style.display !== "none";
                panel.style.display = shown ? "none" : "";
                toggle.querySelector("i").className = shown
                    ? "fas fa-chevron-right" : "fas fa-chevron-down";
            });
        }
        container.appendChild(el);
    });

    const note = document.createElement("div");
    note.className = "panel-note";
    note.style.marginTop = "6px";
    note.innerHTML = '<i class="fas fa-circle-info"></i> Built from ' + data.trade_count +
        ' imported trades' +
        (data.last_import && data.last_import.requested_ts
            ? ' — last import ' + fmtDate(data.last_import.requested_ts) : '') + '.';
    container.appendChild(note);

    // Restore collapsed state from the same prefs array Positions sections
    // use -- toggleSection() already persists to it, nothing new to store.
    const collapsed = (loadPreferences().collapsedSections || []);
    collapsed.forEach(section => {
        if (section.startsWith("tranche-")) {
            const el = document.getElementById(section + "-section");
            if (el) el.classList.add("collapsed");
        }
    });

    // Re-apply an in-progress search after a reload/refresh rebuild
    const searchInput = document.getElementById("trancheSearchInput");
    if (searchInput && searchInput.value) filterTranches(searchInput.value);
}

function filterTranches(searchText) {
    const groups = document.querySelectorAll("#tranches-content .section[data-symbol]");
    let anyVisible = false;
    groups.forEach(el => {
        const match = !searchText || (el.dataset.symbol || "").match(new RegExp(searchText, "i"));
        el.classList.toggle("hidden-by-filter", !match);
        if (match) anyVisible = true;
    });

    let noResults = document.getElementById("tranches-no-results");
    if (groups.length > 0 && !anyVisible) {
        if (!noResults) {
            noResults = document.createElement("div");
            noResults.id = "tranches-no-results";
            noResults.className = "no-results";
            noResults.textContent = "No matching symbols found";
            document.getElementById("tranches-content").appendChild(noResults);
        }
        noResults.style.display = "block";
    } else if (noResults) {
        noResults.style.display = "none";
    }
}

function clearTrancheSearch() {
    const input = document.getElementById("trancheSearchInput");
    input.value = "";
    filterTranches("");
    input.focus();
}

document.addEventListener("DOMContentLoaded", () => {
    const btn = document.getElementById("tranchesRefreshBtn");
    if (btn) btn.addEventListener("click", loadTranches);
    document.getElementById("tranchesExportBtn").addEventListener("click", exportTranches);
    const searchInput = document.getElementById("trancheSearchInput");
    if (searchInput) searchInput.addEventListener("input", (e) => filterTranches(e.target.value));
    const clearBtn = document.getElementById("clearTrancheSearch");
    if (clearBtn) clearBtn.addEventListener("click", clearTrancheSearch);
});

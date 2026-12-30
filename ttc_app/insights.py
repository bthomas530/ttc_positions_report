# Read-only views computed from data the app already has: the expiration
# ladder, "what changed since the last session", the year summary, wash-sale
# warnings and the ticker leaderboard. Pure functions, no I/O.
#
# Everything here is a presentation-layer signal. None of it feeds back into
# tranche matching (tranches.py stays FIFO, reconstructing what IBKR did).

from datetime import datetime, timedelta

WASH_WINDOW_DAYS = 30
LONG_TERM_DAYS = 365

# Events that move option premium cash. PUT_ASSIGNED is deliberately absent:
# it re-attributes premium already counted on the day the put was sold.
PREMIUM_EVENT_TYPES = {'PUT_SOLD', 'PUT_CLOSED', 'CALL_SOLD', 'CALL_CLOSED'}


def _to_date(value):
    """ISO date/datetime string -> date, or None."""
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value)[:19]).date()
    except ValueError:
        return None


def premium_events(events):
    """Yield (when, symbol, amount) for every premium cash event.
    The one definition of "premium collected" shared by the Income tab,
    the year summary, the leaderboard and the morning brief."""
    for event in events:
        if event.get('event_type') not in PREMIUM_EVENT_TYPES or not event.get('ts'):
            continue
        try:
            when = datetime.fromisoformat(event['ts'])
        except ValueError:
            continue
        yield when, event.get('symbol'), event.get('amount') or 0


def week_label(day):
    iso = day.isocalendar()
    return f'{iso[0]}-W{iso[1]:02d}'


def month_label(day):
    return day.strftime('%Y-%m')


# ---------------------------------------------------------------------------
# Expiration ladder
# ---------------------------------------------------------------------------
def expiration_ladder(options_by_symbol):
    """Written options grouped by expiry: how many contracts and how much
    capital comes due on each date.

    Put capital = strike x multiplier x contracts (cash needed if assigned).
    Call value  = strike x multiplier x contracts (what the shares would be
    called away for). `put_pct` is that date's share of all put capital, so
    a pile-up on one Friday stands out."""
    rungs = {}
    for symbol, rows in (options_by_symbol or {}).items():
        for r in rows:
            pos = r.get('position') or 0
            expiry = r.get('expiry')
            if pos >= 0 or not expiry:
                continue
            contracts = abs(pos)
            notional = contracts * (r.get('strike') or 0) * (r.get('multiplier') or 100)
            rung = rungs.setdefault(expiry, {
                'expiry': expiry, 'dte': r.get('dte'),
                'put_contracts': 0, 'put_capital': 0.0,
                'call_contracts': 0, 'call_value': 0.0,
                'itm_contracts': 0, 'symbols': set()})
            if r.get('right') == 'P':
                rung['put_contracts'] += contracts
                rung['put_capital'] += notional
            else:
                rung['call_contracts'] += contracts
                rung['call_value'] += notional
            if r.get('itm'):
                rung['itm_contracts'] += contracts
            rung['symbols'].add(symbol)

    total_put = sum(r['put_capital'] for r in rungs.values())
    ladder = []
    for expiry in sorted(rungs):
        rung = rungs[expiry]
        rung['symbols'] = sorted(rung['symbols'])
        rung['put_capital'] = round(rung['put_capital'], 2)
        rung['call_value'] = round(rung['call_value'], 2)
        rung['put_pct'] = (round(100 * rung['put_capital'] / total_put, 1)
                           if total_put > 0 else 0)
        ladder.append(rung)
    return ladder


# ---------------------------------------------------------------------------
# What changed since the last session
# ---------------------------------------------------------------------------
def previous_trading_day(today):
    """The weekday before `today` (holidays not considered: an extra day of
    history on a Tuesday after a Monday holiday is harmless)."""
    day = today - timedelta(days=1)
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return day


_CHANGE_LABELS = {
    'PUT_SOLD': 'Sold put',
    'PUT_CLOSED': 'Bought back put',
    'PUT_EXPIRED': 'Put expired worthless',
    'CALL_SOLD': 'Sold call',
    'CALL_CLOSED': 'Bought back call',
    'CALL_EXPIRED': 'Call expired worthless',
    'UNMATCHED_SELL': 'Sold shares (no tracked lot)',
}


def _describe(kind, details):
    """The engine's terse event details ("9.0 2027-01-08", "BUY @ 30.0") in
    plain words. Anything unrecognised is passed through unchanged."""
    parts = details.replace('uncovered ', '').split()
    try:
        if kind in ('OPEN', 'CLOSE') and len(parts) == 3 and parts[1] == '@':
            return f'at ${float(parts[2]):,.2f}'
        if kind.startswith(('PUT_', 'CALL_')) and len(parts) == 2:
            return f'${float(parts[0]):g} strike, expires {parts[1]}'
    except ValueError:
        pass
    return details


def recent_changes(events, today):
    """Trade-history events since the previous trading day, one line per
    trade: assignments, expirations, option sales/buybacks, share buys/sells.

    Comes from the imported Flex history, so it is only as fresh as the last
    import (IBKR publishes a day's trades the following morning)."""
    since = previous_trading_day(today)
    merged = {}
    for event in events:
        when = _to_date(event.get('ts'))
        if when is None or when < since or when > today:
            continue
        kind = event.get('event_type')
        details = event.get('details') or ''
        if kind == 'PUT_ASSIGNED':
            continue  # the OPEN event of the same assignment carries qty/price
        if kind == 'OPEN':
            if details.startswith('seeded'):
                continue  # seeded lots are stamped "now" on every rebuild
            label = ('Put assigned, shares bought'
                     if details.startswith('PUT_ASSIGNMENT') else 'Bought shares')
        elif kind == 'CLOSE':
            label = ('Shares called away'
                     if details.startswith('CALL_ASSIGNMENT') else 'Sold shares')
        elif kind in _CHANGE_LABELS:
            label = _CHANGE_LABELS[kind]
        else:
            continue
        # One covered-call trade emits an event per covered lot: merge them
        # back into the single trade Dad actually made.
        key = (event.get('exec_id') or id(event), kind, label)
        item = merged.setdefault(key, {
            'date': when.isoformat(), 'ts': event.get('ts'),
            'symbol': event.get('symbol'), 'kind': kind, 'label': label,
            'details': _describe(kind, details),
            'qty': 0, 'amount': 0.0,
            'assignment': 'ASSIGNMENT' in details})
        item['qty'] += event.get('qty') or 0
        item['amount'] += event.get('amount') or 0
    items = sorted(merged.values(), key=lambda i: (i['ts'] or '', i['symbol'] or ''),
                   reverse=True)
    for item in items:
        item['amount'] = round(item['amount'], 2)
    return {'since': since.isoformat(), 'items': items}


# ---------------------------------------------------------------------------
# Wash sales
# ---------------------------------------------------------------------------
def wash_sale_flags(tranches, today):
    """Advisory wash-sale signals from the tranche history.

    A lot counts as "sold at a loss" when it went out below its purchase
    price (and, for a put-assigned lot, still lost money after the premium
    that lowered its cost). It is flagged when the same symbol was also acquired (bought, or
    put to us by assignment) within 30 days before or after that sale. Shares
    acquired earlier only count if they were still held after the sale:
    shares bought and sold together are not replacement shares.

    Returns (closed, windows):
      closed  {tranche_id: {'replacement_date', 'direction'}}
      windows {symbol: {'until', 'loss_date'}} -- symbols where a loss was
              taken in the last 30 days, so buying again (or being assigned
              on a put) before `until` would make it a wash sale.

    This is a heads-up, not a tax determination: it ignores option contracts
    as replacement securities, other accounts, and exact basis adjustments.
    IBKR's 1099-B is the authority."""
    acquisitions = {}
    for t in tranches:
        opened = _to_date(t.get('opened_ts'))
        if opened and t.get('open_source') in ('BUY', 'PUT_ASSIGNMENT'):
            acquisitions.setdefault(t['symbol'], []).append(
                (opened, _to_date(t.get('closed_ts')), t.get('id')))

    closed = {}
    windows = {}
    for t in tranches:
        sold = _to_date(t.get('closed_ts'))
        if (t.get('status') != 'CLOSED' or sold is None
                or not t.get('open_price') or not t.get('close_price')
                or t['close_price'] >= t['open_price']):
            continue
        # A put-assigned lot is "bought" at the strike, but the put premium
        # lowers its real cost: only a loss if it lost money premium included.
        if t.get('open_source') == 'PUT_ASSIGNMENT' and (t.get('realized_pl') or 0) >= 0:
            continue
        hits = []
        for opened, acq_closed, acq_id in acquisitions.get(t['symbol'], []):
            if acq_id == t.get('id') or abs((opened - sold).days) > WASH_WINDOW_DAYS:
                continue
            if opened <= sold and acq_closed is not None and acq_closed <= sold:
                continue  # bought earlier and already gone by this sale
            hits.append(opened)
        if hits:
            first = min(hits)
            closed[t['id']] = {
                'replacement_date': first.isoformat(),
                'direction': 'after' if first > sold else 'before',
            }
        until = sold + timedelta(days=WASH_WINDOW_DAYS)
        if until >= today:
            current = windows.get(t['symbol'])
            if current is None or until.isoformat() > current['until']:
                windows[t['symbol']] = {'until': until.isoformat(),
                                        'loss_date': sold.isoformat()}
    return closed, windows


# ---------------------------------------------------------------------------
# Year summary (for the accountant)
# ---------------------------------------------------------------------------
def holding_term(tranche):
    """'long' / 'short' by the lot's holding period, 'unknown' when the real
    purchase date isn't in the imported history (seeded lots)."""
    opened = _to_date(tranche.get('opened_ts'))
    closed = _to_date(tranche.get('closed_ts'))
    if tranche.get('inferred') or opened is None or closed is None:
        return 'unknown'
    return 'long' if (closed - opened).days > LONG_TERM_DAYS else 'short'


def year_summaries(events, tranches, today):
    """{year: {by_symbol, by_month, totals}} for every year with activity.

    premium     - net option premium by trade date (sales minus buybacks,
                  net of commissions): the same number the Income tab shows.
    realized_pl - P/L of share lots CLOSED in that year, including the
                  premium attributed to those lots. The two overlap (a lot's
                  premium is in both), so they are reported side by side and
                  must not be added together.
    """
    wash_closed, _ = wash_sale_flags(tranches, today)
    years = {}

    def bucket(year):
        return years.setdefault(year, {'symbols': {}, 'months': {}})

    def symbol_row(year, symbol):
        return bucket(year)['symbols'].setdefault(symbol, {
            'symbol': symbol, 'premium': 0.0, 'realized_pl': 0.0,
            'lots_closed': 0, 'short_term_pl': 0.0, 'long_term_pl': 0.0,
            'unknown_term_pl': 0.0, 'wash_flags': 0})

    def month_row(year, label):
        return bucket(year)['months'].setdefault(
            label, {'month': label, 'premium': 0.0, 'realized_pl': 0.0})

    for when, symbol, amount in premium_events(events):
        symbol_row(when.year, symbol)['premium'] += amount
        month_row(when.year, month_label(when))['premium'] += amount

    for t in tranches:
        closed = _to_date(t.get('closed_ts'))
        if t.get('status') != 'CLOSED' or closed is None:
            continue
        pl = t.get('realized_pl') or 0
        row = symbol_row(closed.year, t['symbol'])
        row['realized_pl'] += pl
        row['lots_closed'] += 1
        row[holding_term(t) + '_term_pl'] += pl
        if t.get('id') in wash_closed:
            row['wash_flags'] += 1
        month_row(closed.year, month_label(closed))['realized_pl'] += pl

    money = ('premium', 'realized_pl', 'short_term_pl', 'long_term_pl', 'unknown_term_pl')
    result = {}
    for year, data in years.items():
        by_symbol = sorted(data['symbols'].values(), key=lambda r: r['symbol'] or '')
        by_month = [data['months'][k] for k in sorted(data['months'])]
        totals = {k: round(sum(r[k] for r in by_symbol), 2) for k in money}
        totals['lots_closed'] = sum(r['lots_closed'] for r in by_symbol)
        totals['wash_flags'] = sum(r['wash_flags'] for r in by_symbol)
        for row in by_symbol:
            for k in money:
                row[k] = round(row[k], 2)
        for row in by_month:
            row['premium'] = round(row['premium'], 2)
            row['realized_pl'] = round(row['realized_pl'], 2)
        result[str(year)] = {'by_symbol': by_symbol, 'by_month': by_month,
                             'totals': totals}
    return result


# ---------------------------------------------------------------------------
# Ticker leaderboard
# ---------------------------------------------------------------------------
def _put_capital_days(trades, today):
    """{symbol: dollar-days of cash tied up securing written puts}.

    Each written put ties up strike x multiplier per contract from the day
    it is sold until it is bought back, expires or is assigned (after which
    the capital shows up as a share lot instead)."""
    open_puts = {}   # (symbol, strike, expiry) -> [[opened_date, contracts]]
    totals = {}

    def add(symbol, strike, multiplier, contracts, start, end):
        days = max((end - start).days, 1)
        totals[symbol] = totals.get(symbol, 0.0) + strike * multiplier * contracts * days

    for trade in trades:
        if trade.get('sec_type') != 'OPT' or trade.get('put_call') != 'P':
            continue
        when = _to_date(trade.get('trade_ts'))
        qty = trade.get('quantity') or 0
        if when is None or qty == 0:
            continue
        key = (trade['symbol'], trade.get('strike') or 0, trade.get('expiry'))
        opening = 'O' in (trade.get('open_close') or '')
        multiplier = trade.get('multiplier') or 100
        if qty < 0 and opening:
            open_puts.setdefault(key, []).append([when, abs(qty), multiplier])
        elif qty > 0 and not opening:
            remaining = qty
            queue = open_puts.get(key, [])
            while remaining > 0 and queue:
                lot = queue[0]
                take = min(lot[1], remaining)
                add(key[0], key[1], lot[2], take, lot[0], when)
                lot[1] -= take
                remaining -= take
                if lot[1] <= 0:
                    queue.pop(0)

    for (symbol, strike, expiry), queue in open_puts.items():
        end = min(today, _to_date(expiry) or today)
        for opened, contracts, multiplier in queue:
            add(symbol, strike, multiplier, contracts, opened, max(end, opened))
    return totals


def ticker_leaderboard(trades, tranches, events, prices, today):
    """Per symbol: what the wheel has actually paid, and how hard the capital
    worked to earn it.

      premium        net option premium, all imported history
      stock_closed   P/L on closed share lots, premium excluded
      stock_open     unrealized P/L on open share lots at the current price
      total          the three added together
      capital_days   dollars tied up x days (share lots at cost, plus cash
                     securing written puts)
      annualized_pct total / capital_days x 365

    `partial` marks symbols holding a seeded lot (bought before the imported
    history): its real purchase date is unknown, so it adds no capital-days
    and the annualized figure overstates."""
    rows = {}

    def row(symbol):
        return rows.setdefault(symbol, {
            'symbol': symbol, 'premium': 0.0, 'stock_closed': 0.0,
            'stock_open': 0.0, 'capital_days': 0.0, 'partial': False,
            'first': None})

    def seen(symbol, day):
        r = row(symbol)
        if day and (r['first'] is None or day < r['first']):
            r['first'] = day

    for when, symbol, amount in premium_events(events):
        row(symbol)['premium'] += amount
        seen(symbol, when.date())

    for t in tranches:
        r = row(t['symbol'])
        opened = _to_date(t.get('opened_ts'))
        closed = _to_date(t.get('closed_ts'))
        qty = t.get('qty') or 0
        open_price = t.get('open_price') or 0
        if t.get('status') == 'CLOSED':
            r['stock_closed'] += (t.get('realized_pl') or 0) - (t.get('premium') or 0)
        else:
            price = prices.get(t['symbol']) or 0
            if price:
                r['stock_open'] += (price - open_price) * qty
        if opened is None or t.get('inferred'):
            r['partial'] = True
            continue
        seen(t['symbol'], opened)
        end = closed if (t.get('status') == 'CLOSED' and closed) else today
        r['capital_days'] += open_price * qty * max((end - opened).days, 1)

    for symbol, dollar_days in _put_capital_days(trades, today).items():
        row(symbol)['capital_days'] += dollar_days

    board = []
    for r in rows.values():
        total = r['premium'] + r['stock_closed'] + r['stock_open']
        span = max((today - r['first']).days, 1) if r['first'] else None
        board.append({
            'symbol': r['symbol'],
            'premium': round(r['premium'], 2),
            'stock_closed': round(r['stock_closed'], 2),
            'stock_open': round(r['stock_open'], 2),
            'total': round(total, 2),
            'avg_capital': round(r['capital_days'] / span, 2) if span and r['capital_days'] else None,
            'annualized_pct': (round(100 * total / r['capital_days'] * 365, 1)
                               if r['capital_days'] > 0 else None),
            'partial': r['partial'],
        })
    board.sort(key=lambda r: -r['total'])
    return board


# ---------------------------------------------------------------------------
# Upcoming dates (ex-dividend, earnings)
# ---------------------------------------------------------------------------
def upcoming(dates_by_symbol, symbols, today, days):
    """[{symbol, date, days, ...extra}] for `symbols` whose date falls within
    the next `days` days. `dates_by_symbol` is {symbol: {'date': iso, ...}}."""
    out = []
    for symbol in symbols:
        entry = dates_by_symbol.get(symbol) or {}
        when = _to_date(entry.get('date'))
        if when is None or not (0 <= (when - today).days <= days):
            continue
        out.append({**entry, 'symbol': symbol, 'date': when.isoformat(),
                    'days': (when - today).days})
    out.sort(key=lambda e: (e['date'], e['symbol']))
    return out


def earnings_before_expiry(entry, expiry, today):
    """The earnings date if it lands between today and the option's expiry
    (inclusive), else None. `entry` is {'date': iso, 'estimate': bool}."""
    when = _to_date((entry or {}).get('date'))
    exp = _to_date(expiry)
    if when is None or exp is None or not (today <= when <= exp):
        return None
    return when.isoformat()


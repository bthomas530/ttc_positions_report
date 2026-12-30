import os
import sys

from datetime import date

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from test_tranches import buy_stock, close_option, sell_option, sell_stock

from ttc_app import insights
from ttc_app.tranches import income_summary, rebuild_tranches


def build(trades):
    tranches, events = rebuild_tranches(trades)
    for i, t in enumerate(tranches, 1):
        t.setdefault('id', i)   # the DB assigns ids; the pure engine does not
    return tranches, events


def opt(symbol, right, strike, expiry, position, dte=5, itm=False):
    return {'right': right, 'strike': strike, 'expiry': expiry, 'position': position,
            'multiplier': 100, 'dte': dte, 'itm': itm}


class TestExpirationLadder:
    def test_groups_written_options_by_expiry(self):
        ladder = insights.expiration_ladder({
            'AA': [opt('AA', 'P', 30, '2026-07-17', -2), opt('AA', 'C', 40, '2026-07-17', -1, itm=True)],
            'BB': [opt('BB', 'P', 10, '2026-07-24', -4), opt('BB', 'P', 10, '2026-07-24', 3)],
        })
        assert [r['expiry'] for r in ladder] == ['2026-07-17', '2026-07-24']
        first, second = ladder
        assert (first['put_contracts'], first['put_capital']) == (2, 6000.0)
        assert (first['call_contracts'], first['call_value']) == (1, 4000.0)
        assert first['itm_contracts'] == 1 and first['symbols'] == ['AA']
        # the long put on BB is not capital at risk
        assert (second['put_contracts'], second['put_capital']) == (4, 4000.0)
        assert (first['put_pct'], second['put_pct']) == (60.0, 40.0)

    def test_empty(self):
        assert insights.expiration_ladder({}) == []


class TestRecentChanges:
    def test_previous_trading_day_skips_weekend(self):
        assert insights.previous_trading_day(date(2026, 6, 8)) == date(2026, 6, 5)   # Mon -> Fri
        assert insights.previous_trading_day(date(2026, 6, 10)) == date(2026, 6, 9)

    def test_assignment_is_one_line_and_old_trades_drop_out(self):
        _, events = build([
            sell_option('P', 30.0, '2026-06-05', 1, 1.0, '2026-05-20T10:00:00'),
            close_option('P', 30.0, '2026-06-05', 1, 0.0, '2026-06-05T16:20:00', codes='A'),
            buy_stock(100, 30.0, '2026-06-05T16:20:00', codes='A'),
            sell_option('C', 32.0, '2026-06-19', 1, 0.5, '2026-06-08T09:45:00'),
        ])
        changes = insights.recent_changes(events, date(2026, 6, 8))
        assert changes['since'] == '2026-06-05'
        labels = [i['label'] for i in changes['items']]
        assert labels == ['Sold call', 'Put assigned, shares bought']
        assigned = changes['items'][1]
        assert assigned['assignment'] and assigned['qty'] == 100
        assert assigned['details'] == 'at $30.00'
        assert changes['items'][0]['details'] == '$32 strike, expires 2026-06-19'

    def test_seeded_lots_are_not_news(self):
        _, events = rebuild_tranches([], current_positions=[{'symbol': 'AA', 'shares': 100, 'avgCost': 20.0}])
        assert insights.recent_changes(events, date.today())['items'] == []


class TestWashSales:
    def test_loss_then_rebuy_within_30_days_is_flagged(self):
        tranches, _ = build([
            buy_stock(100, 50.0, '2026-03-02T10:00:00'),
            sell_stock(100, 45.0, '2026-06-01T10:00:00'),
            buy_stock(100, 44.0, '2026-06-20T10:00:00'),
        ])
        closed, windows = insights.wash_sale_flags(tranches, date(2026, 6, 25))
        sold = next(t for t in tranches if t['status'] == 'CLOSED')
        assert closed[sold['id']] == {'replacement_date': '2026-06-20', 'direction': 'after'}
        assert windows['AA'] == {'until': '2026-07-01', 'loss_date': '2026-06-01'}

    def test_gain_or_late_rebuy_is_not(self):
        gain, _ = build([buy_stock(100, 40.0, '2026-03-02T10:00:00'),
                         sell_stock(100, 45.0, '2026-06-01T10:00:00'),
                         buy_stock(100, 44.0, '2026-06-20T10:00:00')])
        late, _ = build([buy_stock(100, 50.0, '2026-03-02T10:00:00'),
                         sell_stock(100, 45.0, '2026-06-01T10:00:00'),
                         buy_stock(100, 44.0, '2026-07-02T10:00:00')])
        assert insights.wash_sale_flags(gain, date(2026, 6, 25)) == ({}, {})
        closed, windows = insights.wash_sale_flags(late, date(2026, 7, 5))
        assert closed == {} and windows == {}   # 31 days later, window over

    def test_lots_bought_and_sold_together_do_not_flag_each_other(self):
        tranches, _ = build([
            buy_stock(100, 50.0, '2026-05-20T10:00:00'),
            buy_stock(100, 51.0, '2026-05-21T10:00:00'),
            sell_stock(200, 45.0, '2026-06-01T10:00:00'),
        ])
        closed, _ = insights.wash_sale_flags(tranches, date(2026, 6, 2))
        assert closed == {}

    def test_shares_bought_before_and_still_held_do_flag(self):
        tranches, _ = build([
            buy_stock(100, 50.0, '2026-03-02T10:00:00'),
            buy_stock(100, 46.0, '2026-05-25T10:00:00'),
            sell_stock(100, 45.0, '2026-06-01T10:00:00'),   # FIFO closes the March lot
        ])
        closed, _ = insights.wash_sale_flags(tranches, date(2026, 6, 2))
        assert list(closed.values()) == [{'replacement_date': '2026-05-25', 'direction': 'before'}]


class TestYearSummary:
    TRADES = [
        sell_option('P', 30.0, '2025-12-19', 1, 1.0, '2025-12-01T10:00:00'),            # +99
        close_option('P', 30.0, '2025-12-19', 1, 0.0, '2025-12-19T16:20:00', codes='Ep'),
        buy_stock(100, 40.0, '2026-01-05T10:00:00'),
        sell_option('C', 45.0, '2026-02-20', 1, 2.0, '2026-01-06T10:00:00'),            # +199
        close_option('C', 45.0, '2026-02-20', 1, 0.5, '2026-02-10T10:00:00'),           # -51
        sell_stock(100, 43.0, '2026-03-02T10:00:00'),
    ]

    def test_buckets_by_year_and_matches_income_tab(self):
        tranches, events = build(self.TRADES)
        years = insights.year_summaries(events, tranches, date(2026, 6, 1))
        assert sorted(years) == ['2025', '2026']
        assert years['2025']['totals']['premium'] == 99.0
        y = years['2026']
        assert y['totals']['premium'] == 148.0
        assert [m['month'] for m in y['by_month']] == ['2026-01', '2026-02', '2026-03']
        row = y['by_symbol'][0]
        closed = next(t for t in tranches if t['status'] == 'CLOSED')
        assert row['realized_pl'] == round(closed['realized_pl'], 2)
        assert row['short_term_pl'] == row['realized_pl'] and row['long_term_pl'] == 0
        assert row['lots_closed'] == 1
        # same premium definition as the Income tab
        summary = income_summary(events, [closed])
        assert round(sum(m['amount'] for m in summary['monthly_premium']), 2) == 99.0 + 148.0

    def test_this_week_is_zero_when_latest_trade_is_old(self):
        tranches, events = build(self.TRADES)
        from datetime import datetime
        summary = income_summary(events, [], today=datetime(2026, 6, 1))
        assert summary['this_week'] == 0 and summary['this_month'] == 0
        summary = income_summary(events, [], today=datetime(2026, 2, 11))
        assert summary['this_week'] == -51.0 and summary['this_month'] == -51.0

    def test_holding_term(self):
        assert insights.holding_term({'opened_ts': '2025-01-01T10:00:00', 'closed_ts': '2026-01-02T10:00:00'}) == 'long'
        assert insights.holding_term({'opened_ts': '2025-01-01T10:00:00', 'closed_ts': '2026-01-01T10:00:00'}) == 'short'
        assert insights.holding_term({'opened_ts': '2025-01-01T10:00:00', 'closed_ts': '2026-06-01T10:00:00',
                                      'inferred': 1}) == 'unknown'


class TestLeaderboard:
    def test_annualized_return_on_capital_days(self):
        trades = [
            buy_stock(100, 40.0, '2026-01-01T10:00:00', commission=0.0),
            sell_option('C', 45.0, '2026-02-20', 1, 2.0, '2026-01-02T10:00:00', commission=0.0),
            close_option('C', 45.0, '2026-02-20', 1, 0.0, '2026-02-20T16:20:00', codes='Ep'),
            sell_stock(100, 42.0, '2026-04-11T10:00:00', commission=0.0),   # held 100 days
        ]
        tranches, events = build(trades)
        board = insights.ticker_leaderboard(trades, tranches, events, {}, date(2026, 6, 1))
        row = board[0]
        assert (row['premium'], row['stock_closed'], row['stock_open'], row['total']) == (200.0, 200.0, 0.0, 400.0)
        # 400 on $4,000 for 100 days = 10% -> 36.5% a year
        assert row['annualized_pct'] == 36.5 and row['partial'] is False

    def test_cash_secured_put_counts_as_capital(self):
        trades = [
            sell_option('P', 30.0, '2026-01-31', 1, 1.0, '2026-01-01T10:00:00', commission=0.0),
            close_option('P', 30.0, '2026-01-31', 1, 0.0, '2026-01-31T16:20:00', codes='Ep'),
        ]
        tranches, events = build(trades)
        row = insights.ticker_leaderboard(trades, tranches, events, {}, date(2026, 6, 1))[0]
        # $100 on $3,000 for 30 days
        assert row['annualized_pct'] == round(100 * 100 / (3000 * 30) * 365, 1)

    def test_seeded_lot_marks_partial_and_open_shares_use_price(self):
        tranches, events = rebuild_tranches([], current_positions=[{'symbol': 'AA', 'shares': 100, 'avgCost': 20.0}])
        row = insights.ticker_leaderboard([], tranches, events, {'AA': 23.0}, date(2026, 6, 1))[0]
        assert row['partial'] is True and row['stock_open'] == 300.0 and row['annualized_pct'] is None


class TestDates:
    def test_upcoming_window(self):
        dates = {'AA': {'date': '2026-06-10', 'amount': 0.1}, 'BB': {'date': '2026-07-30'},
                 'CC': {'date': '2026-05-30'}, 'DD': {'date': None}}
        out = insights.upcoming(dates, ['AA', 'BB', 'CC', 'DD', 'EE'], date(2026, 6, 1), 14)
        assert out == [{'date': '2026-06-10', 'amount': 0.1, 'symbol': 'AA', 'days': 9}]

    def test_earnings_before_expiry(self):
        entry = {'date': '2026-06-10', 'estimate': True}
        today = date(2026, 6, 1)
        assert insights.earnings_before_expiry(entry, '2026-06-19', today) == '2026-06-10'
        assert insights.earnings_before_expiry(entry, '2026-06-10', today) == '2026-06-10'
        assert insights.earnings_before_expiry(entry, '2026-06-05', today) is None
        assert insights.earnings_before_expiry(entry, '2026-06-19', date(2026, 6, 11)) is None
        assert insights.earnings_before_expiry(None, '2026-06-19', today) is None


class TestWashSalePutAssigned:
    def test_assigned_lot_that_still_made_money_is_not_a_loss(self):
        def lots(put_price):
            tranches, _ = build([
                sell_option('P', 50.0, '2026-05-15', 1, put_price, '2026-05-01T10:00:00'),
                close_option('P', 50.0, '2026-05-15', 1, 0.0, '2026-05-15T16:20:00', codes='A'),
                buy_stock(100, 50.0, '2026-05-15T16:20:00', codes='A'),
                sell_stock(100, 48.0, '2026-06-01T10:00:00'),
                buy_stock(100, 47.0, '2026-06-10T10:00:00'),
            ])
            return insights.wash_sale_flags(tranches, date(2026, 6, 12))[0]
        assert lots(put_price=3.0) == {}          # +$3 premium beats the $2 drop
        assert len(lots(put_price=0.5)) == 1      # still a loss after premium

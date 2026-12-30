# External price sources and symbol helpers.
# Fallback chain (after IBKR): Yahoo Finance -> Cboe delayed quotes -> disk cache.

import http.cookiejar
import json
import logging
import ssl
import urllib.error
import urllib.parse
import urllib.request

from datetime import datetime, timedelta, timezone

logger = logging.getLogger(__name__)

USER_AGENT = 'TTC-Positions-Report'

# Use certifi's CA bundle when available (needed on macOS dev setups where
# Python lacks system certs); production Windows uses the OS cert store.
try:
    import certifi
    _SSL_CONTEXT = ssl.create_default_context(cafile=certifi.where())
except ImportError:
    _SSL_CONTEXT = ssl.create_default_context()


def _urlopen(req, timeout):
    return urllib.request.urlopen(req, timeout=timeout, context=_SSL_CONTEXT)


def is_cusip(symbol):
    """Check if a symbol looks like a CUSIP identifier (bonds).
    CUSIPs are 9-character alphanumeric with digits mixed in."""
    if len(symbol) < 8:
        return False
    digit_count = sum(1 for c in symbol if c.isdigit())
    return digit_count >= 3  # Real stock tickers rarely have 3+ digits


def fetch_yahoo_prices(symbols, user_agent=USER_AGENT):
    """Fetch price data from Yahoo Finance for multiple symbols.
    Returns dict of {symbol: {last, open, close, high, low, change, source}}"""
    if not symbols:
        return {}

    results = {}
    # Filter out non-stock symbols (CUSIPs, bonds)
    valid_symbols = [s for s in symbols if not is_cusip(s)]
    if not valid_symbols:
        return {}

    # Use the v8 chart endpoint for each symbol (more reliable than v7 quote)
    for symbol in valid_symbols:
        try:
            url = f'https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?range=1d&interval=1d'
            req = urllib.request.Request(url, headers={
                'User-Agent': user_agent,
                'Accept': 'application/json'
            })
            with _urlopen(req, timeout=5) as response:
                data = json.loads(response.read().decode('utf-8'))

            chart = data.get('chart', {}).get('result', [])
            if chart:
                meta = chart[0].get('meta', {})
                current_price = meta.get('regularMarketPrice', 0)
                prev_close = meta.get('chartPreviousClose', 0) or meta.get('previousClose', 0)

                # Try to get OHLC from indicators
                indicators = chart[0].get('indicators', {}).get('quote', [{}])
                quote = indicators[0] if indicators else {}
                opens = quote.get('open', [])
                highs = quote.get('high', [])
                lows = quote.get('low', [])

                open_price = opens[-1] if opens and opens[-1] is not None else current_price
                high_price = highs[-1] if highs and highs[-1] is not None else current_price
                low_price = lows[-1] if lows and lows[-1] is not None else current_price
                close_price = prev_close if prev_close else current_price

                change = current_price - close_price if close_price else 0

                if current_price and current_price > 0:
                    results[symbol] = {
                        'last': current_price,
                        'open': open_price,
                        'close': close_price,
                        'high': high_price,
                        'low': low_price,
                        'change': change,
                        'source': 'yahoo'
                    }
        except urllib.error.HTTPError as e:
            logger.debug(f'Yahoo Finance HTTP error for {symbol}: {e.code}')
        except Exception as e:
            logger.debug(f'Yahoo Finance error for {symbol}: {e}')

    if results:
        logger.info(f'Yahoo Finance fallback: got prices for {len(results)}/{len(valid_symbols)} symbols')

    return results


def parse_cboe_quote(payload):
    """Parse Cboe delayed-quote JSON into our price dict, or None if unusable."""
    data = payload.get('data') or {}
    last = data.get('current_price')
    if not last or last <= 0:
        return None
    prev_close = data.get('prev_day_close') or 0
    return {
        'last': last,
        'open': data.get('open') or last,
        'close': prev_close or last,
        'high': data.get('high') or last,
        'low': data.get('low') or last,
        'change': data.get('price_change')
                  if data.get('price_change') is not None
                  else (last - prev_close if prev_close else 0),
        'source': 'cboe'
    }


def fetch_cboe_prices(symbols, user_agent=USER_AGENT):
    """Fetch delayed quotes from Cboe's public CDN (keyless, ~15 min delayed).
    Returns dict of {symbol: {last, open, close, high, low, change, source}}"""
    if not symbols:
        return {}

    results = {}
    valid_symbols = [s for s in symbols if not is_cusip(s)]
    for symbol in valid_symbols:
        try:
            # Request the symbol as-is: stripping suffixes like .TEN would
            # silently return the price of a different security.
            cboe_symbol = symbol.upper()
            url = f'https://cdn.cboe.com/api/global/delayed_quotes/quotes/{cboe_symbol}.json'
            req = urllib.request.Request(url, headers={
                'User-Agent': user_agent,
                'Accept': 'application/json',
            })
            with _urlopen(req, timeout=5) as response:
                payload = json.loads(response.read().decode('utf-8'))
            parsed = parse_cboe_quote(payload)
            if parsed:
                results[symbol] = parsed
        except urllib.error.HTTPError as e:
            logger.debug(f'Cboe HTTP error for {symbol}: {e.code}')
        except Exception as e:
            logger.debug(f'Cboe error for {symbol}: {e}')

    if results:
        logger.info(f'Cboe fallback: got prices for {len(results)}/{len(valid_symbols)} symbols')

    return results


_BROWSER_UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
               '(KHTML, like Gecko) Chrome/126.0 Safari/537.36')


def parse_yahoo_earnings(payload):
    """{symbol: {'date': 'YYYY-MM-DD', 'estimate': bool}} from a Yahoo v7
    quote response. `estimate` means the company hasn't confirmed the date."""
    results = {}
    for quote in (payload.get('quoteResponse') or {}).get('result') or []:
        ts = quote.get('earningsTimestampStart') or quote.get('earningsTimestamp')
        symbol = quote.get('symbol')
        if not ts or not symbol:
            continue
        # Yahoo stamps the date in exchange-local time; its own offset field
        # avoids needing a timezone database here.
        offset = timedelta(milliseconds=quote.get('gmtOffSetMilliseconds') or -18000000)
        day = (datetime.fromtimestamp(ts, timezone.utc) + offset).date()
        results[symbol] = {'date': day.isoformat(),
                           'estimate': bool(quote.get('isEarningsDateEstimate', True))}
    return results


def fetch_yahoo_earnings(symbols):
    """Next earnings date per symbol from Yahoo, in one batched request.

    Off-piste: there is no free keyless earnings API. Yahoo's v7 quote
    endpoint has the date but rejects requests without a session "crumb", so
    this does what the browser does -- pick up a cookie from fc.yahoo.com
    (which answers 404 but still sets it), trade it for a crumb, then ask.
    It also wants a browser User-Agent. Returns {} on any failure: a missing
    earnings date must never break a refresh."""
    symbols = [s for s in symbols if not is_cusip(s)]
    if not symbols:
        return {}
    try:
        opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
            urllib.request.HTTPSHandler(context=_SSL_CONTEXT))
        opener.addheaders = [('User-Agent', _BROWSER_UA)]
        try:
            opener.open('https://fc.yahoo.com', timeout=8).close()
        except urllib.error.HTTPError:
            pass  # expected 404; the cookie is set anyway
        with opener.open('https://query1.finance.yahoo.com/v1/test/getcrumb', timeout=8) as r:
            crumb = r.read().decode('utf-8').strip()
        url = ('https://query1.finance.yahoo.com/v7/finance/quote?'
               + urllib.parse.urlencode({
                   'symbols': ','.join(symbols), 'crumb': crumb,
                   'fields': 'earningsTimestamp,earningsTimestampStart,isEarningsDateEstimate'}))
        with opener.open(url, timeout=10) as r:
            results = parse_yahoo_earnings(json.loads(r.read().decode('utf-8')))
        logger.info(f'Earnings dates: got {len(results)}/{len(symbols)} symbols from Yahoo')
        return results
    except Exception as e:
        logger.warning(f'Could not fetch earnings dates: {e}')
        return {}

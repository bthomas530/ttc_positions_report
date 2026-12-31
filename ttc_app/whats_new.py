# What changed in each release, in Dad's words. Shown once in a window the
# first time the app starts after updating (see record_version_transition).
# Add an entry here for every release that changes something he would notice.

WHATS_NEW = {
    '2.8.1': [
        'The Positions export now includes your option positions, one row per contract, below the stock rows in the same file.',
    ],
    '2.8.0': [
        'Export now really saves a file. It goes to your Downloads folder and the folder opens to show it. Tranches and Income have their own Export buttons too.',
        'Morning Brief at the top of Positions: what expires this week, what is at risk, ex-dividend and earnings dates coming up, premium against your goals, and what changed since the last session.',
        'Expiration Ladder: contracts and cash at stake on each expiration date, so a crowded Friday stands out.',
        'EARNINGS badge on any written option that expires after the company reports.',
        'Income tab: a year summary you can export for the accountant, and a leaderboard of which tickers have actually paid.',
        'Tranches tab: a warning when a lot sold at a loss may be a wash sale, and when buying a ticker again would create one.',
        'Updates now install themselves. The app restarts on its own when one arrives; you can turn this off in Settings.',
        'Settings has a "Report a problem" box that saves your note and the logs for Brandon, plus buttons to open the logs and backups folders.',
        'The database is backed up once a day, and the icons no longer need the internet to show up.',
    ],
}


def notes_between(previous_version, current_version, parse_version):
    """Notes for every release after previous_version up to current_version,
    newest first: [{'version', 'notes'}]."""
    low, high = parse_version(previous_version), parse_version(current_version)
    versions = sorted((v for v in WHATS_NEW if low < parse_version(v) <= high),
                      key=parse_version, reverse=True)
    return [{'version': v, 'notes': WHATS_NEW[v]} for v in versions]

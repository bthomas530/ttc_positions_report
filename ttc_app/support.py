# Remote-support plumbing: everything here writes small files into the
# Dropbox-synced app folder so Brandon can see what happened on Dad's PC
# without asking him to find or send anything.

import json
import logging
import os
import platform
import shutil
import subprocess

from collections import deque
from datetime import datetime

logger = logging.getLogger(__name__)

HEALTH_FILE = 'health.json'
REPORTS_DIR = 'reports'


class ErrorMemory(logging.Handler):
    """Remembers the last few ERROR log records for the health file."""

    def __init__(self, capacity=10):
        super().__init__(level=logging.ERROR)
        self.records = deque(maxlen=capacity)

    def emit(self, record):
        try:
            self.records.append({
                'ts': datetime.fromtimestamp(record.created).isoformat(timespec='seconds'),
                'message': record.getMessage()[:500],
            })
        except Exception:
            pass


error_memory = ErrorMemory()


def write_health(app_dir, info):
    """Write health.json atomically (Dropbox must never sync a half file)."""
    path = os.path.join(app_dir, HEALTH_FILE)
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(info, f, indent=2, default=str)
    os.replace(tmp, path)
    return path


def create_problem_report(app_dir, note, diagnostics=None, ui_state=None, now=None):
    """Save Dad's note plus today's logs and a diagnostics snapshot into
    reports/report_<timestamp>/ next to the app. Returns the folder."""
    now = now or datetime.now()
    folder = os.path.join(app_dir, REPORTS_DIR, f'report_{now:%Y%m%d_%H%M%S}')
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, 'note.txt'), 'w', encoding='utf-8') as f:
        f.write(f'{now:%Y-%m-%d %H:%M:%S}\n\n{note.strip()}\n')
    for name, payload in (('diagnostics.json', diagnostics), ('ui_state.json', ui_state)):
        if payload is not None:
            with open(os.path.join(folder, name), 'w', encoding='utf-8') as f:
                json.dump(payload, f, indent=2, default=str)
    # The newest log folder, not today's: logs are filed under the day the
    # app was STARTED, and it may have been left running overnight.
    log_root = os.path.join(app_dir, 'log')
    days = sorted(d for d in os.listdir(log_root)
                  if os.path.isdir(os.path.join(log_root, d))) if os.path.isdir(log_root) else []
    if days:
        log_dir = os.path.join(log_root, days[-1])
        for name in os.listdir(log_dir):
            try:
                shutil.copy2(os.path.join(log_dir, name), os.path.join(folder, name))
            except OSError as e:
                logger.warning(f'Could not copy {name} into the report: {e}')
    return folder


def reveal_in_file_manager(path):
    """Open Explorer/Finder with `path` selected. Best-effort."""
    try:
        if platform.system() == 'Windows':
            # One string, not an argv list: Explorer parses its own command
            # line and only accepts /select,"<path>" in exactly this shape
            # (list2cmdline would quote it differently when the path has spaces).
            subprocess.Popen(f'explorer /select,"{os.path.normpath(path)}"')
        elif platform.system() == 'Darwin':
            subprocess.Popen(['open', '-R', path])
    except Exception as e:
        logger.warning(f'Could not reveal {path}: {e}')


def open_folder(path):
    """Open a folder in Explorer/Finder. Best-effort."""
    try:
        if platform.system() == 'Windows':
            os.startfile(path)  # noqa: only exists on Windows
        elif platform.system() == 'Darwin':
            subprocess.Popen(['open', path])
    except Exception as e:
        logger.warning(f'Could not open {path}: {e}')

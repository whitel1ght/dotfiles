#!/usr/bin/env python3
"""Offline aggregate of assistant usage; never emit session contents or paths."""
import argparse
import datetime as dt
import hashlib
import json
from pathlib import Path

FIELDS = ('input', 'cacheRead', 'cacheWrite')


def label(value):
    # Model metadata is untrusted: stable opaque labels avoid leaking arbitrary text.
    if not isinstance(value, str) or not value:
        return 'unknown'
    return 'id-' + hashlib.sha256(value.encode('utf-8', 'replace')).hexdigest()[:12]


def timestamp(value):
    try:
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return dt.datetime.fromtimestamp(value / 1000, dt.timezone.utc)
        if isinstance(value, str):
            result = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
            return result.astimezone(dt.timezone.utc) if result.tzinfo else None
    except (ValueError, OverflowError, OSError):
        pass
    return None


def aggregate(root, now, known_providers=(), known_models=()):
    totals = dict.fromkeys(FIELDS, 0)
    groups = {}
    gaps = dict.fromkeys(('new', 'switch', 'same_at_most_5m', 'same_over_5m'), 0)
    skipped = errors = files = 0
    start = now - dt.timedelta(days=7)
    for path in sorted(root.rglob('*.jsonl')):
        files += 1
        events = []
        try:
            with path.open(encoding='utf-8') as stream:
                for line in stream:
                    try:
                        row = json.loads(line)
                    except (ValueError, UnicodeError):
                        skipped += 1
                        continue
                    if not isinstance(row, dict) or row.get('type') != 'message':
                        continue
                    msg = row.get('message')
                    if not isinstance(msg, dict) or msg.get('role') != 'assistant':
                        continue
                    stamp = timestamp(msg.get('timestamp')) or timestamp(row.get('timestamp'))
                    if stamp is None or not start <= stamp <= now:
                        continue
                    usage = msg.get('usage')
                    if not isinstance(usage, dict) or any(type(usage.get(k)) is not int or usage[k] < 0 for k in FIELDS):
                        skipped += 1
                        continue
                    values = tuple(usage[k] for k in FIELDS)
                    if not any(values):
                        continue
                    key = (label(msg.get('provider')), label(msg.get('model')))
                    events.append((stamp, key, values))
        except (OSError, UnicodeError):
            errors += 1
        events.sort(key=lambda event: event[0])
        previous = None
        for stamp, key, values in events:
            group = groups.setdefault(key, {'count': 0, **dict.fromkeys(FIELDS, 0),
                                            'same_model_gaps': {}})
            group['count'] += 1
            for field, value in zip(FIELDS, values):
                totals[field] += value
                group[field] += value
            if previous is None:
                gaps['new'] += 1
            elif previous[1] != key:
                gaps['switch'] += 1
            else:
                bucket = 'same_over_5m' if (stamp - previous[0]).total_seconds() > 300 else 'same_at_most_5m'
                gaps[bucket] += 1
                gap = group['same_model_gaps'].setdefault(bucket, {'count': 0, **dict.fromkeys(FIELDS, 0)})
                gap['count'] += 1
                for field, value in zip(FIELDS, values):
                    gap[field] += value
            previous = stamp, key
    for group in groups.values():
        group['cache_read_fraction'] = fraction(group)
        for gap in group['same_model_gaps'].values():
            gap['cache_read_fraction'] = fraction(gap)
    providers = {label(value): value for value in known_providers if value}
    models = {label(value): value for value in known_models if value}
    denominator = sum(totals.values())
    return {'window': 'last 7 days', 'files': files, 'unreadable_files': errors,
            'malformed_or_missing_usage': skipped, 'totals': totals,
            'uncached_input': totals['input'],
            'cache_read_fraction': totals['cacheRead'] / denominator if denominator else None,
            'provider_model': [{'provider': providers.get(p, p), 'model': models.get(m, m), **data}
                               for (p, m), data in sorted(groups.items())],
            'within_file_gaps': gaps}


def fraction(values):
    denominator = sum(values[field] for field in FIELDS)
    return values['cacheRead'] / denominator if denominator else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sessions', type=Path, default=Path.home() / '.pi/agent/sessions', help='session directory (default: ~/.pi/agent/sessions)')
    parser.add_argument('--known-provider', action='append', default=[], metavar='LABEL', help='operator-approved safe provider label (repeatable)')
    parser.add_argument('--known-model', action='append', default=[], metavar='LABEL', help='operator-approved safe model label (repeatable)')
    args = parser.parse_args()
    if not args.sessions.is_dir():
        parser.error('session directory is missing or inaccessible')
    print(json.dumps(aggregate(args.sessions, dt.datetime.now(dt.timezone.utc), args.known_provider, args.known_model), indent=2))


if __name__ == '__main__':
    main()

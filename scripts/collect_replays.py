"""Public Showdown replays of the Reg M-D Bo3 ladder -> training data for the learned team preview (engine/distill.js).

    python scripts/collect_replays.py <data dir> [--min-rating 1250] [--pages 400]

Reads the replay search (newest first) back to the newest replay already saved, keeps the games where a player was
rated at least --min-rating before the game, and appends one line per game to <data dir>/replays.jsonl:
  { id, t, game, rating: [r1, r2], teams: [packed1, packed2], brought: [[species...], ...], leads: [[a, b], ...],
    winner: 0 | 1 | null, turns }
Teams are Showdown's packed open team sheets (no stat points). Also writes <data dir>/ladder.json (top 100 of the
ladder: the rating of #100 is the level the training imitates).
Public endpoints, a plain User-Agent, one request every ~0.4 s.
"""
import json
import os
import re
import sys
import time
import urllib.request

try:  # Windows PCs with HTTPS inspection: use the system certificates
    import truststore
    truststore.inject_into_ssl()
except Exception:
    pass

FORMAT = 'gen9championsvgc2026regmdbo3'
UA = {'User-Agent': 'vgc-coach/1.0 (personal research tool)'}


def get(url, tries=3):
    for k in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
                return r.read().decode('utf-8')
        except Exception as e:
            if k == tries - 1:
                raise
            time.sleep(3 * (k + 1))


def parse(log):
    rating, teams, brought, leads = [None, None], [None, None], [[], []], [[], []]
    names, winner, turns, game, started = ['', ''], None, 0, 1, False
    for line in log.split('\n'):
        f = line.split('|')
        if len(f) < 2:
            continue
        k = f[1]
        if k == 'player' and len(f) >= 4 and f[2] in ('p1', 'p2'):
            i = int(f[2][1]) - 1
            names[i] = f[3]
            if len(f) >= 6 and f[5].strip().isdigit():
                rating[i] = int(f[5])
        elif k == 'showteam' and f[2] in ('p1', 'p2'):
            teams[int(f[2][1]) - 1] = '|'.join(f[3:])
        elif k == 'uhtml' and len(f) >= 4 and f[2] == 'bestof':
            m = re.search(r'Game (\d)', f[3])
            if m:
                game = int(m.group(1))
        elif k in ('switch', 'drag', 'replace') and len(f) >= 4:
            m = re.match(r'p([12])[ab]', f[2])
            if not m:
                continue
            i = int(m.group(1)) - 1
            sp = f[3].split(',')[0]
            sp = re.sub(r'-Mega(-[XYZ])?$', '', sp)
            if sp not in brought[i]:
                brought[i].append(sp)
            if not started and len(leads[i]) < 2 and sp not in leads[i]:
                leads[i].append(sp)
        elif k == 'turn':
            started = True
            turns = int(f[2])
        elif k == 'win':
            winner = 0 if f[2] == names[0] else 1 if f[2] == names[1] else None
    if not all(teams) or not all(len(l) == 2 for l in leads):
        return None
    return {'rating': rating, 'teams': teams, 'brought': brought, 'leads': leads, 'winner': winner, 'turns': turns, 'game': game}


def main():
    out = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith('--') else 'train-data'
    arg = lambda n, d: type(d)(sys.argv[sys.argv.index(n) + 1]) if n in sys.argv else d
    min_rating, max_pages = arg('--min-rating', 1250), arg('--pages', 400)
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, 'replays.jsonl')
    seen, newest = set(), 0
    if os.path.exists(path):
        for line in open(path, encoding='utf-8'):
            try:
                r = json.loads(line)
                seen.add(r['id'])
                newest = max(newest, r['t'])
            except Exception:
                pass
    lad = json.loads(get(f'https://pokemonshowdown.com/ladder/{FORMAT}.json'))['toplist'][:100]
    cutoff = round(lad[-1]['elo']) if lad else None
    json.dump({'format': FORMAT, 'updated': int(time.time()), 'top100_cutoff': cutoff,
               'top': [{'user': x['username'], 'elo': round(x['elo']), 'games': x['w'] + x['l']} for x in lad]},
              open(os.path.join(out, 'ladder.json'), 'w', encoding='utf-8'))
    added, scanned, before, pages = 0, 0, None, 0
    with open(path, 'a', encoding='utf-8') as fo:
        while pages < max_pages:
            url = f'https://replay.pokemonshowdown.com/search.json?format={FORMAT}' + (f'&before={before}' if before else '')
            page = json.loads(get(url))
            pages += 1
            if not page:
                break
            more = len(page) > 50
            page = page[:50]
            stop = False
            for x in page:
                scanned += 1
                if x['uploadtime'] < newest - 3600:  # one hour of overlap with the last run, then stop
                    stop = True
                    break
                if x['id'] in seen or x.get('private') or (x.get('rating') or 0) < min_rating - 150:
                    continue
                try:
                    d = json.loads(get(f"https://replay.pokemonshowdown.com/{x['id']}.json"))
                    g = parse(d['log'])
                except Exception as e:
                    print('skip', x['id'], e)
                    continue
                time.sleep(0.4)
                if not g or max(r or 0 for r in g['rating']) < min_rating:
                    continue
                g = {'id': x['id'], 't': x['uploadtime'], **g}
                fo.write(json.dumps(g, separators=(',', ':')) + '\n')
                seen.add(x['id'])
                added += 1
            if stop or not more:
                break
            before = page[-1]['uploadtime']
            time.sleep(0.4)
    oldest = time.strftime('%Y-%m-%d %H:%M', time.gmtime(before)) if before else '-'
    print(f'replays: {added} new (rating >= {min_rating}), {scanned} scanned on {pages} pages back to {oldest} UTC, '
          f'{len(seen)} in total; top 100 cutoff {cutoff}')


if __name__ == '__main__':
    main()

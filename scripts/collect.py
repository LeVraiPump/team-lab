"""Collect Regulation M-D teams from tournaments and the VGCPastes repository.

Sources
  - Victory Road circuit (online): circuit.victoryroad.pro/tournament/<slug>  -> vrpastes API (OTS, no stat points)
  - pokedata.ovh (official, RK9): standings2/standings/<id>_Masters.json + RosterData/<id>.json (OTS team lists)
  - VGCPastes repository (Google Sheet, Champions M-D tab) -> pokepast.es/<id>/json (full sets with stat points)

  - Limitless (online events, the ones labmaus.net lists): play.limitlesstcg.com/api (full OTS team lists)

New events are discovered on every run (index pages are always re-read); results of an event are cached once the
event is over, so an update only downloads what is new. Settings: config.json (regulation window, thresholds).

Output: data/raw/* (cached downloads) and data/teams.json (every team, normalised, with metadata).
Run:   python scripts/collect.py [--refresh]      (--refresh re-downloads everything)
"""
import json
import math, re, sys, time, csv, io, ssl, datetime, urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from names import clean_mon, clean_species, mega_form  # official item / move / ability / nature spellings

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
RAW.mkdir(parents=True, exist_ok=True)
REFRESH = "--refresh" in sys.argv
CFG = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
REG = CFG["regulation"]
TOP_N = CFG["sources"]["top_n"]
SHEET_ID = CFG["sources"]["vgcpastes_sheet"]["id"]
SHEET_GID = CFG["sources"]["vgcpastes_sheet"]["gid"]
TODAY = datetime.date.today().isoformat()

try:
    import truststore  # antivirus on this PC inspects HTTPS: use the Windows certificate store
    truststore.inject_into_ssl()
except ImportError:
    pass


def in_regulation(date):
    return REG["start"] <= date[:10] <= REG["end"]


EXCLUDE = [(re.compile(e["pattern"], re.I), e.get("why", "")) for e in CFG["sources"].get("exclude_events", [])]
EXCLUDED = set()


def excluded(name):
    """Events config.json leaves out (e.g. played in another regulation than their date says)."""
    for pat, why in EXCLUDE:
        if name and pat.search(name):
            if name not in EXCLUDED:
                EXCLUDED.add(name)
                log(f"  - excluded: {name} ({why})")
            return True
    return False


def finished(date, days=2):
    """An event this old is over: its results can be cached for good."""
    return (datetime.date.today() - datetime.date.fromisoformat(date[:10])).days >= days


def log(*a):
    print(*a, flush=True)


def get(url, cache_name=None, binary=False, fresh=False):
    """fresh=True: always re-download (index pages, events still running), but keep the file as a fallback."""
    path = RAW / cache_name if cache_name else None
    if path and path.exists() and not REFRESH and not fresh:
        return path.read_bytes() if binary else path.read_text(encoding="utf-8")
    req = urllib.request.Request(url, headers={"User-Agent": "vgc-coach/1.0 (personal research tool)"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                data = r.read()
            break
        except Exception as e:  # noqa
            if attempt == 2:
                if path and path.exists():  # offline: use the last copy
                    log(f"  ! {url} unreachable ({e}), using the cached copy")
                    return path.read_bytes() if binary else path.read_text(encoding="utf-8")
                raise
            time.sleep(2 + attempt * 3)
    time.sleep(0.35)  # be polite
    if path:
        path.write_bytes(data)
    return data if binary else data.decode("utf-8")


# ---------------------------------------------------------------- name normalisation (to Showdown names)
FORM_MAP = {
    "Indeedee [Female]": "Indeedee-F", "Indeedee [Male]": "Indeedee",
    "Basculegion [Male]": "Basculegion", "Basculegion [Female]": "Basculegion-F",
    "Meowstic [Female]": "Meowstic-F", "Meowstic [Male]": "Meowstic",
    "Floette [Eternal Flower]": "Floette-Eternal",
    "Sinistcha [Unremarkable Form]": "Sinistcha", "Sinistcha [Masterpiece Form]": "Sinistcha",
    "Tauros [Paldean Form - Blaze Breed]": "Tauros-Paldea-Blaze",
    "Tauros [Paldean Form - Aqua Breed]": "Tauros-Paldea-Aqua",
    "Tauros [Paldean Form - Combat Breed]": "Tauros-Paldea-Combat",
    "Rotom [Wash Rotom]": "Rotom-Wash", "Rotom [Heat Rotom]": "Rotom-Heat", "Rotom [Mow Rotom]": "Rotom-Mow",
    "Rotom [Frost Rotom]": "Rotom-Frost", "Rotom [Fan Rotom]": "Rotom-Fan",
    "Maushold [Family of Four]": "Maushold-Four", "Maushold [Family of Three]": "Maushold",
    "Lycanroc [Dusk Form]": "Lycanroc-Dusk", "Lycanroc [Midnight Form]": "Lycanroc-Midnight",
    "Ninetales [Alolan Form]": "Ninetales-Alola", "Persian [Alolan Form]": "Persian-Alola",
    "Slowking [Galarian Form]": "Slowking-Galar", "Slowbro [Galarian Form]": "Slowbro-Galar",
}


def to_id(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


_DEX = ROOT / "vendor" / "pokemon-showdown" / "data" / "pokedex.ts"
_ALIASES = ROOT / "vendor" / "pokemon-showdown" / "data" / "aliases.ts"
_unesc = lambda n: re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m.group(1), 16)), n)  # "Sirfetch\u2019d"
DEX_NAMES = {to_id(n): n for n in map(_unesc, re.findall(r'\bname: "([^"]+)"', _DEX.read_text(encoding="utf-8")))} if _DEX.exists() else {}
# Showdown's own short names for a form ("Tauros-Paldea" = Tauros-Paldea-Combat): accepted like the full name
if _ALIASES.exists():
    for _a, _n in re.findall(r'^\t"?([a-z0-9]+)"?: "([^"]+)",', _ALIASES.read_text(encoding="utf-8"), re.M):
        if to_id(_unesc(_n)) in DEX_NAMES and _a not in DEX_NAMES:
            DEX_NAMES[_a] = DEX_NAMES[to_id(_unesc(_n))]
PREFIX_FORMS = {"Alolan": "Alola", "Hisuian": "Hisui", "Galarian": "Galar", "Paldean": "Paldea"}

# Last resort for a form spelt a source's own way ("Tauros Blaze Breed-Paldea", "Low Key Toxtricity", "Paldean Tauros
# Blaze Breed"): the same words in any order as one Showdown name, ignoring filler words and with regional
# adjectives as Showdown writes them. Only an unambiguous match is used.
_WORD = {"alolan": "alola", "galarian": "galar", "hisuian": "hisui", "paldean": "paldea", "female": "f", "male": ""}
_FILLER = {"form", "forme", "breed", "the", "of", "style", "mode", "flower"}


def _words(name):
    out = []
    for w in re.split(r"[\s\-\[\]()_/,]+", name.lower()):
        w = to_id(w)
        w = _WORD.get(w, w)
        if w and w not in _FILLER:
            out.append(w)
    return frozenset(out)


_BY_WORDS = {}
for _n in set(DEX_NAMES.values()):
    _BY_WORDS.setdefault(_words(_n), set()).add(_n)


def resolve_species(s):
    """Showdown name for s, or None when no Showdown Pokémon matches."""
    if to_id(s) in DEX_NAMES:
        return DEX_NAMES[to_id(s)]
    hits = _BY_WORDS.get(_words(s), set())
    if len(hits) == 1:
        return next(iter(hits))
    # a bare regional form ("Paldean Tauros"): Showdown's short name for it
    w = sorted(_words(s), key=lambda x: x in _WORD.values())
    if len(w) == 2:
        return DEX_NAMES.get(w[0] + w[1])
    return None


def norm_species(s):
    """Showdown name for a species as a source writes it (unknown names are returned as they are)."""
    n = _norm_species(s)
    if not DEX_NAMES or to_id(n) in DEX_NAMES:
        return DEX_NAMES.get(to_id(n), n)
    return resolve_species(n) or resolve_species(s) or n


def known_species(s):
    return not DEX_NAMES or to_id(s) in DEX_NAMES


def _norm_species(s):
    s = s.strip().replace("♀", "-F").replace("♂", "")
    if s in FORM_MAP:
        return FORM_MAP[s]
    if to_id(s) in DEX_NAMES:
        return DEX_NAMES[to_id(s)]
    m = re.match(r"(Alolan|Hisuian|Galarian|Paldean) (.+)$", s)  # Limitless: "Alolan Ninetales"
    if m:
        return norm_species(f"{m.group(2)}-{PREFIX_FORMS[m.group(1)]}")
    m = re.match(r"(.+?) (\w+) Form$", s)  # "Tatsugiri Droopy Form"
    if m:
        return norm_species(f"{m.group(1)}-{m.group(2)}")
    if s == "Eternal Flower Floette":
        return "Floette-Eternal"
    m = re.match(r"(Heat|Wash|Mow|Frost|Fan) Rotom$", s)
    if m:
        return f"Rotom-{m.group(1)}"
    m = re.match(r"(.+?) \[(Hisuian|Alolan|Galarian|Paldean) Form\]$", s)
    if m:
        return m.group(1) + "-" + {"Hisuian": "Hisui", "Alolan": "Alola", "Galarian": "Galar", "Paldean": "Paldea"}[m.group(2)]
    m = re.match(r"(.+?) \[(.+?)\]$", s)
    if m:
        r = resolve_species(s)  # "Rotom [Heat Form]", "Toxtricity [Low Key Form]"
        if r:
            return r
        print("  ! unknown form, kept base species:", s)
        return m.group(1)
    m = re.match(r"(.+?) (Dusk|Midnight)$", s)
    if m:
        return norm_species(f"{m.group(1)}-{m.group(2)}")
    return s


def valid_team(mons):
    """Six known species (drops broken pastes such as an HTML page or a block without a species line)."""
    return len(mons) == 6 and (not DEX_NAMES or all(to_id(m["species"]) in DEX_NAMES for m in mons))


def mon(species, item, ability, nature, moves, evs=None, gender=None):
    return clean_mon({"species": norm_species(species), "item": item or "", "ability": ability or "", "nature": nature or "",
                      "moves": [m for m in moves if m], "evs": evs, "gender": gender})


# ---------------------------------------------------------------- Victory Road
MONTHS = {m: i for i, m in enumerate(["January", "February", "March", "April", "May", "June", "July", "August",
                                       "September", "October", "November", "December"], 1)}


def discover_vr():
    """Every tournament linked from the circuit home page whose own page says 'Regulation Set <reg>'."""
    home = get("https://circuit.victoryroad.pro/", "vr_home.html", fresh=True)
    events = []
    for slug in sorted(set(re.findall(r'/tournament/([a-z0-9-]+)"', home))):
        cache = RAW / f"vr_{slug}.html"
        html = get(f"https://circuit.victoryroad.pro/tournament/{slug}", f"vr_{slug}.html")
        reg = re.search(r"Regulation Set (M-[A-Z])", html)
        d = re.search(r"(\d{1,2}) (" + "|".join(MONTHS) + r") · ", html)
        if not reg or not d:
            continue
        month = MONTHS[d.group(2)]
        year = 2026 if month >= 9 else 2027  # VR Circuit season: September 2026 - August 2027
        date = f"{year}-{month:02d}-{int(d.group(1)):02d}"
        if not finished(date, 1):  # still running: read it again next time
            html = get(f"https://circuit.victoryroad.pro/tournament/{slug}", f"vr_{slug}.html", fresh=True)
        title = re.search(r"<h1[^>]*>(.*?)</h1>", html, re.S)
        name = re.sub(r"<[^>]+>", "", title.group(1)).strip() if title else slug
        if reg.group(1) == REG["name"] and in_regulation(date) and not excluded(name):
            events.append({"slug": slug, "name": name, "date": date, "kind": "online", "html": html})
    return events


VR_METAGAME = []


def vr_metagame(ev, html, rows):
    """Victory Road's own Metagame and Megas tables for one event, rebuilt from the data of its page: per Pokémon (and
    per Mega: a Pokémon holding its own Mega Stone) the teams that brought it and their game wins / losses, byes left
    out (VR's rule). An event still running is marked finished: false (build_meta weighs it by the rounds played)."""
    hist = []
    if '"h":[' in html:
        i = html.index('"h":[')
        hist, _ = json.JSONDecoder().raw_decode(html[i + 4:])
    species, megas, n_teams, rounds = {}, {}, 0, 0
    for k, row in enumerate(rows):
        icons = row[5] or []
        if not icons:
            continue  # no known team: VR leaves these players out too
        n_teams += 1
        h = hist[k] if k < len(hist) else []
        w, l = sum(1 for r in h if r[2] == "V"), sum(1 for r in h if r[2] == "D")
        if not h:  # no round detail: the record, which may count byes
            w, l = [int(x) for x in re.findall(r"\d+", row[4])[:2]]
        rounds = max(rounds, sum(1 for r in h if isinstance(r[0], int) and r[2] in "VDB"))
        for ic in icons:
            sp = clean_species(norm_species(ic[1]))
            if not known_species(sp):
                continue
            for table, name in ((species, sp), (megas, mega_form(sp, ic[3] if len(ic) > 3 else ""))):
                if name:
                    e = table.setdefault(name, [0, 0, 0])
                    e[0] += 1; e[1] += w; e[2] += l
    total = math.ceil(math.log2(max(len(rows), 2))) + 2  # VR's Swiss length: 252 players -> 10 rounds, 277 -> 11
    return {"event": ev["name"], "slug": ev["slug"], "date": ev["date"], "players": len(rows), "teams": n_teams,
            "finished": finished(ev["date"], 1), "rounds_played": rounds, "swiss_rounds": total,
            "species": species, "megas": megas}


def collect_vr():
    teams, field = [], []
    for ev in discover_vr():
        html = ev["html"]
        i = html.index('"j":[')
        rows, _ = json.JSONDecoder().raw_decode(html[i + 4:])
        n_players = len(rows)
        if n_players < CFG["sources"]["online_min_players"]:
            continue
        VR_METAGAME.append(vr_metagame(ev, html, rows))
        log(f"Victory Road {ev['date']} {ev['name']}: {n_players} players")
        for row in rows:
            name, _, country, rank, record, icons, link = row[:7]
            w, l = [int(x) for x in re.findall(r"\d+", record)[:2]]
            species = [ic[1] for ic in icons]
            sp = [clean_species(norm_species(s)) for s in species]
            if not all(known_species(s) for s in sp):  # a broken row (e.g. an HTML page instead of a team)
                log(f"  ! {name}: unknown Pokémon left out of the field: {[s[:40] for s in sp if not known_species(s)]}")
                sp = [s for s in sp if known_species(s)]
            field.append({"event": ev["name"], "date": ev["date"], "player": name, "rank": rank, "wins": w, "losses": l,
                          "species": sp})
            if rank > TOP_N or not link:
                continue
            pid = link.rstrip("/").split("/")[-1]
            try:
                data = json.loads(get(f"https://vrpaste-backend.vercel.app/api/paste/{pid}?lang=english", f"vrpaste_{pid}.json"))
            except Exception as e:  # noqa  a deleted or private paste: skip this team, not the whole update
                log(f"  ! {name}: team paste not readable ({e}), skipped")
                continue
            mons = [mon(p["species"], p.get("item"), p.get("ability"), p.get("nature"), p.get("moves", [])) for p in data["teams"]]
            teams.append({"id": f"{ev['slug']}-{rank}", "source": "victoryroad", "event": ev["name"], "kind": ev["kind"],
                          "date": ev["date"], "players": n_players, "player": name, "country": country, "rank": rank,
                          "wins": w, "losses": l, "paste_url": "https://" + link, "mons": mons})
    return teams, field


# ---------------------------------------------------------------- pokedata / RK9 official
def pd_last_day(text):
    """'December 4-6, 2026' / 'October 31-November 1, 2026' / 'March 07, 2026' -> last day, ISO."""
    year = int(re.search(r"(\d{4})\s*$", text).group(1))
    months = re.findall("|".join(MONTHS), text)
    day = int(re.findall(r"\d{1,2}", text.split(",")[0])[-1])
    return f"{year}-{MONTHS[months[-1]]:02d}-{day:02d}"


def discover_pokedata():
    html = get("https://www.pokedata.ovh/standings2/", "pd_home.html", fresh=True)
    events = []
    for m in re.finditer(r'<div class="tournament vg"[^>]*>\s*<div class="title">(.*?)</div>\s*<div class="dates">(.*?)</div>'
                         r'.*?name="id" value="(\d+)"', html, re.S):
        title, dates, eid = m.group(1).strip(), m.group(2).strip(), m.group(3)
        if not re.search(r"\bVGC?\b", title):
            continue
        try:
            date = pd_last_day(dates)
        except Exception:  # noqa
            continue
        name = re.sub(r"\s*Pokémon VGC? ", " ", title)
        if in_regulation(date) and not excluded(name):
            events.append({"id": eid, "name": name, "date": date, "kind": "official"})
    return events


def collect_pokedata():
    teams, field = [], []
    for ev in discover_pokedata():
        fresh = not finished(ev["date"], 2)
        try:
            st = json.loads(get(f"https://www.pokedata.ovh/standings2/standings/{ev['id']}_Masters.json", f"pd_{ev['id']}_standings.json", fresh=fresh))
            roster = json.loads(get(f"https://www.pokedata.ovh/standings2/RosterData/{ev['id']}.json", f"pd_{ev['id']}_roster.json", fresh=fresh))
        except Exception as e:  # noqa
            log(f"  ! {ev['name']}: no Masters standings yet ({e})")
            continue
        by_name = {}
        for p in roster:
            if p.get("d") == "M":
                by_name.setdefault((p["n"], p["c"]), p)
        players = st["standings"]["players"]
        log(f"Official {ev['date']} {ev['name']}: {len(players)} Masters")
        for place, p in enumerate(players, 1):
            r = by_name.get((p["n"], p["c"]))
            if not r or not r.get("tl"):
                continue
            mons = [mon(m[5], m[6], m[4], m[2], m[7]) for m in r["tl"]]
            w, l, t = p["s"]
            key = f"pd{ev['id']}:{p['i']}"
            field.append({"event": ev["name"], "date": ev["date"], "player": p["n"], "rank": place, "wins": w, "losses": l,
                          "species": [x["species"] for x in mons], "key": key, "mons": mons})
            for rnd in p.get("r") or []:
                opp, res = rnd[0], rnd[1]
                if opp is not None and p["i"] < opp and res in (0, 3):  # each match once (from the lower index)
                    MATCHES.append({"event": ev["name"], "date": ev["date"], "a": key, "b": f"pd{ev['id']}:{opp}", "winner": "a" if res == 3 else "b"})
            if place <= TOP_N:
                teams.append({"id": f"pd{ev['id']}-{place}", "source": "rk9", "event": ev["name"], "kind": ev["kind"], "date": ev["date"],
                              "players": len(players), "player": p["n"], "country": p["c"], "rank": place, "wins": w, "losses": l,
                              "paste_url": "https://rk9.gg/teamlist/public/" + r["Team List"], "mons": mons})
    return teams, field


# ---------------------------------------------------------------- Limitless (the online events labmaus.net lists)
# Rule from Pump: the regulation name ("M-D") in the title, at least 100 players, inside the regulation window.
def collect_limitless():
    teams, field = [], []
    events = json.loads(get("https://play.limitlesstcg.com/api/tournaments?game=VGC&limit=500", "limitless_list.json", fresh=True))
    events = [e for e in events if REG["name"] in e["name"] and e.get("players", 0) >= CFG["sources"]["online_min_players"]
              and in_regulation(e["date"]) and not excluded(e["name"])]
    for ev in sorted(events, key=lambda e: e["date"]):
        st = json.loads(get(f"https://play.limitlesstcg.com/api/tournaments/{ev['id']}/standings", f"limitless_{ev['id']}.json",
                            fresh=not finished(ev["date"], 2)))
        ranked = sorted([p for p in st if p.get("placing")], key=lambda p: p["placing"])
        if not ranked:
            log(f"  ! {ev['name']}: no final placings yet, skipped")
            continue
        log(f"Limitless {ev['date'][:10]} {ev['name']}: {len(st)} players")
        try:
            pairings = json.loads(get(f"https://play.limitlesstcg.com/api/tournaments/{ev['id']}/pairings", f"limitless_{ev['id']}_pairings.json",
                                      fresh=not finished(ev["date"], 2)))
        except Exception as e:  # noqa
            pairings = []
            log(f"  ! no pairings for {ev['name']}: {e}")
        for m in pairings:
            p1, p2, win = m.get("player1"), m.get("player2"), m.get("winner")
            if not p1 or not p2 or win in (-1, None):
                continue
            k = f"lim{ev['id'][-6:]}:"
            MATCHES.append({"event": ev["name"], "date": ev["date"][:10], "a": k + p1, "b": k + p2,
                            "winner": "a" if win == p1 else "b" if win == p2 else None})
        for p in st:
            dl = p.get("decklist") or []
            if not dl:
                continue
            mons = [mon(m["name"], m.get("item"), m.get("ability"), m.get("nature"), m.get("attacks", [])) for m in dl]
            rec = p.get("record") or {}
            w, l = rec.get("wins", 0), rec.get("losses", 0)
            entry = {"event": ev["name"], "date": ev["date"][:10], "player": p["name"], "rank": p.get("placing") or 999,
                     "wins": w, "losses": l, "species": [m["species"] for m in mons if known_species(m["species"])]}
            if valid_team(mons):  # its games can be replayed (real matches): six Pokémon the simulator knows
                entry.update({"key": f"lim{ev['id'][-6:]}:{p['player']}", "mons": mons})
            else:
                log(f"  ! {p['name']}: team left out of the real matches: {[m['species'] for m in mons if not known_species(m['species'])]}")
            field.append(entry)
            if p.get("placing") and p["placing"] <= TOP_N:
                teams.append({"id": f"lim-{ev['id'][-6:]}-{p['placing']}", "source": "limitless", "event": ev["name"], "kind": "online",
                              "date": ev["date"][:10], "players": ev["players"], "player": p["name"], "country": p.get("country", ""),
                              "rank": p["placing"], "wins": w, "losses": l,
                              "paste_url": f"https://play.limitlesstcg.com/tournament/{ev['id']}/player/{p['player']}/teamlist",
                              "mons": mons})
    return teams, field


# ---------------------------------------------------------------- VGCPastes repository
def parse_paste(text):
    mons = []
    for block in re.split(r"\r?\n\s*\r?\n", text.strip()):
        lines = [l.strip() for l in block.strip().splitlines() if l.strip()]
        if not lines:
            continue
        head = lines[0]
        item = ""
        if " @ " in head:
            head, item = head.rsplit(" @ ", 1)
        gender = None
        g = re.search(r"\((M|F)\)\s*$", head)
        if g:
            gender = g.group(1)
            head = head[:g.start()].strip()
        m = re.search(r"\(([^()]+)\)\s*$", head)  # nickname (Species)
        species = m.group(1) if m else head
        ability, nature, evs, moves = "", "", {}, []
        for l in lines[1:]:
            if l.startswith("Ability:"):
                ability = l.split(":", 1)[1].strip()
            elif l.endswith("Nature"):
                nature = l.replace("Nature", "").strip()
            elif l.startswith("EVs:"):
                for part in l[4:].split("/"):
                    v, st = part.strip().split(" ", 1)
                    evs[st.strip().lower()] = int(v)
            elif l.startswith("-"):
                moves.append(l[1:].strip())
        if species == "Basculegion" and gender == "F":
            species = "Basculegion-F"
        mons.append(mon(species, item.strip(), ability, nature, moves, evs or None, gender))
    return mons


def sheet_date(text):
    for fmt in ("%d %b %Y", "%d %B %Y", "%Y-%m-%d", "%m/%d/%Y"):
        try:
            return datetime.datetime.strptime(text.strip(), fmt).date().isoformat()
        except ValueError:
            pass
    return TODAY


MATCHES = []  # real games (pairings) between two registered teams: used to check the AI against reality


def collect_sheet():
    text = get(f"https://docs.google.com/spreadsheets/d/{SHEET_ID}/export?format=csv&gid={SHEET_GID}", "vgcpastes_md.csv", fresh=True)
    rows = list(csv.reader(io.StringIO(text)))
    hdr = next(i for i, r in enumerate(rows) if r and r[0] == "Team ID")
    H = rows[hdr]
    col = {name: H.index(name) for name in ["Team ID", "Team Description", "Full Name", "Pokepaste", "EVs", "Date Shared", "Tournament / Event", "Rank"]}
    teams = []
    for r in rows[hdr + 1:]:
        if not r or not r[0].startswith("MD"):
            continue
        url = r[col["Pokepaste"]].strip()
        if "pokepast.es" not in url:
            continue
        pid = url.rstrip("/").split("/")[-1]
        try:
            data = json.loads(get(f"https://pokepast.es/{pid}/json", f"pokepaste_{pid}.json"))
        except Exception as e:  # noqa
            print("  ! paste failed", url, e)
            continue
        if "regmd" not in (data.get("notes") or "regmd").lower() and "m-d" not in (data.get("notes") or "").lower():
            pass  # the repository tab is M-D already; notes are informative only
        event, rank = r[col["Tournament / Event"]].strip(), r[col["Rank"]].strip()
        if excluded(event):
            continue
        teams.append({"id": r[0], "source": "vgcpastes", "event": "" if event in ("-", "") else event, "kind": "community",
                      "date": sheet_date(r[col["Date Shared"]]), "player": r[col["Full Name"]], "rank_text": "" if rank in ("-", "") else rank,
                      "has_evs": r[col["EVs"]].strip().lower() == "yes", "title": r[col["Team Description"]],
                      "paste_url": url, "mons": parse_paste(data["paste"])})
    log(f"VGCPastes: {len(teams)} teams")
    return teams


if __name__ == "__main__":
    vr, vr_field = collect_vr()
    pd, pd_field = collect_pokedata()
    lim, lim_field = collect_limitless()
    sheet = collect_sheet()
    for name, lst in (("VR", vr), ("RK9", pd), ("Limitless", lim), ("VGCPastes", sheet)):
        bad = [t for t in lst if not valid_team(t["mons"])]
        for t in bad:
            print(f"  ! dropped {name} team {t['id']} ({t['paste_url']}): {[m['species'] for m in t['mons']]}")
            lst.remove(t)
    out = {"generated": time.strftime("%Y-%m-%d %H:%M"), "format": "gen9championsvgc2026regmd",
           "teams": vr + pd + lim + sheet, "field": vr_field + pd_field + lim_field, "matches": MATCHES,
           "vr_metagame": VR_METAGAME}
    (ROOT / "data" / "teams.json").write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"teams: {len(out['teams'])} (top {TOP_N}: {len(vr) + len(pd) + len(lim)}, VGCPastes: {len(sheet)}); "
          f"field entries: {len(out['field'])}; real matches: {len(MATCHES)}; VR metagame tables: {len(VR_METAGAME)}")

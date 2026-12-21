"""Weight the collected teams and build the meta used by the simulator and the web app.

Input : data/teams.json (scripts/collect.py)
Output: data/meta.json
  pokemon : per species -> games, wins, win rate (shrunk), usage in top cuts, success score, common sets
  teams   : deduplicated meta teams with weight, archetype and a full Showdown paste (stat points filled in)
  sets    : weighted distributions (items, abilities, natures, moves, spreads) per species, for the evolver

Weighting (all multiplicative):
  event    = log(players)/log(1000), x official bonus for official (RK9) events (measured, see official_weight.py)
  placement= max(0.25, 1 - 0.15*log2(rank))            1st 1.00, 2nd .85, 4th .70, 8th .55, 16th .40, 32nd .25
  record   = Laplace win rate of the run / 0.5          e.g. 9-2 -> 1.54
  success  = (geometric mean of the 6 species' success / 1) ^ 2
             species success = shrunk field win rate / 0.5 (2 500+ players, prior = 20 games at 50%)
  VGCPastes teams without a result: 0.12 ; with a result noted in the sheet: 0.30 (times success)
  recency  = 0.5 ^ (age in days / half_life_days)       a result loses half its weight every 14 days (config.json)
Teams never leave the pool because of age: their weight just keeps shrinking.
Regulation change: teams are only removed when the format changes. The top teams of the previous regulation
(data/archive/meta_<reg>.json, written on every build) are kept as a temporary pool until the new regulation has
carry_over.until_events events; their weight shrinks as the new events arrive, then they leave (config.json).
Field win rates are recency-weighted too, so a Pokémon that stops winning loses its success bonus.
Teams sharing the same 6 species and items are merged (weights added); a VGCPastes copy gives its stat points.
Rank changes and Pokémon trends are measured against the previous data/meta.json.
"""
import json, math, re, collections, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
D = json.loads((ROOT / "data" / "teams.json").read_text(encoding="utf-8"))
from names import clean_mon, clean_species, mega_form, legal_ability, SPECIES_ABILITIES, ITEM_SPRITE, MOVE_TYPE  # official spellings
for _t in D["teams"]:
    _t["mons"] = [clean_mon(m) for m in _t["mons"]]
for _f in D["field"]:
    if _f.get("mons"):
        _f["mons"] = [clean_mon(m) for m in _f["mons"]]
        _f["species"] = [m["species"] for m in _f["mons"]]
    else:
        _f["species"] = [clean_species(x) for x in _f["species"]]
# a set written with its Mega's ability (Raichu "No Guard", Charizard "Drought"...) gets the Pokémon's own ability back:
# the one most players use with it, else its first one
_ab_use = collections.defaultdict(collections.Counter)
for _t in D["teams"]:
    for _m in _t["mons"]:
        if _m["ability"] and legal_ability(_m["species"], _m["ability"]):
            _ab_use[_m["species"]][_m["ability"]] += 1
for _t in D["teams"]:
    for _m in _t["mons"]:
        if not legal_ability(_m["species"], _m["ability"]) or (not _m["ability"] and _m["species"] in SPECIES_ABILITIES):
            _m["ability"] = (_ab_use[_m["species"]].most_common(1) or [[SPECIES_ABILITIES[_m["species"]][0]]])[0][0]
CFG = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
W = CFG["weighting"]
TODAY = datetime.date.today()
PREV_PATH = ROOT / "data" / "meta.json"
PREV = json.loads(PREV_PATH.read_text(encoding="utf-8")) if PREV_PATH.exists() else None
# Trends and "new" flags compare with the pool of the previous data collection. Rebuilding the same data (the
# update runs this script twice; a name fix needs a rebuild) keeps that baseline instead of comparing with itself.
if PREV and PREV.get("baseline") and PREV.get("generated") == D["generated"]:
    BASE = PREV["baseline"]
elif PREV:
    BASE = {"generated": PREV.get("generated"), "pokemon": {pp["species"]: pp["weighted_usage"] for pp in PREV.get("pokemon", [])},
            "teams": {pt["id"]: pt["meta_rank"] for pt in PREV.get("teams", [])}, "events": [e["name"] for e in PREV.get("events", [])]}
else:
    BASE = None


def age_days(date):
    try:
        return max(0, (TODAY - datetime.date.fromisoformat(str(date)[:10])).days)
    except ValueError:
        return 0


def recency(date):
    return 0.5 ** (age_days(date) / W["half_life_days"])
STATS = ["hp", "atk", "def", "spa", "spd", "spe"]
STAT_LABEL = {"hp": "HP", "atk": "Atk", "def": "Def", "spa": "SpA", "spd": "SpD", "spe": "Spe"}
NATURES = {  # plus, minus
    "Adamant": ("atk", "spa"), "Bold": ("def", "atk"), "Brave": ("atk", "spe"), "Calm": ("spd", "atk"),
    "Careful": ("spd", "spa"), "Gentle": ("spd", "def"), "Hasty": ("spe", "def"), "Impish": ("def", "spa"),
    "Jolly": ("spe", "spa"), "Lax": ("def", "spd"), "Lonely": ("atk", "def"), "Mild": ("spa", "def"),
    "Modest": ("spa", "atk"), "Naive": ("spe", "spd"), "Naughty": ("atk", "spd"), "Quiet": ("spa", "spe"),
    "Rash": ("spa", "spd"), "Relaxed": ("def", "spe"), "Sassy": ("spd", "spe"), "Timid": ("spe", "atk"),
}
PRIOR_GAMES = W["prior_games"]

# ---------------------------------------------------------------- official vs online
OFFICIAL_INFO = {"mode": "fixed", "value": W["official_bonus"]} if not isinstance(W["official_bonus"], str) else None
if OFFICIAL_INFO is None:
    prior = W.get("official_bonus_prior", 2.5)
    ow = ROOT / "data" / "official_weight.json"
    m = json.loads(ow.read_text(encoding="utf-8")) if ow.exists() else None
    if m and not set(m.get("official_events", [])) & {t["event"] for t in D["teams"] if t.get("kind") == "official"}:
        m = None  # measured on events that are no longer in the pool
    if m:
        n_off = len(m.get("official_events", []))
        measured = m["mirror"]["best"]
        value = min(4.0, max(1.5, (2 * prior + n_off * measured) / (2 + n_off)))
        OFFICIAL_INFO = {"mode": "auto", "value": round(value, 2), "measured": measured, "prior": prior,
                         "official_events": n_off, "online_side": m["best"], "games": m["mirror"]["games"],
                         "rare_slots": m["rare_slots"], "distinct": m["distinct_per_team"]}
    else:
        OFFICIAL_INFO = {"mode": "prior", "value": prior}
OFFICIAL_BONUS = OFFICIAL_INFO["value"]
OFFICIAL_EVENTS = {t["event"] for t in D["teams"] if t.get("kind") == "official"}


def key_species(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


# ---------------------------------------------------------------- species success from the whole field
field = collections.defaultdict(lambda: {"wins": 0.0, "losses": 0.0, "entries": 0.0, "games_raw": 0, "recent": 0.0})
n_recent = 0.0
item_field = collections.defaultdict(lambda: [0.0, 0.0, 0])  # (species, item) -> weighted wins, losses, games
for f in D["field"]:
    r = recency(f.get("date")) * (OFFICIAL_BONUS if f["event"] in OFFICIAL_EVENTS else 1.0)
    recent = age_days(f.get("date")) <= 7
    n_recent += recent
    for s in set(f["species"]):
        e = field[s]
        e["wins"] += r * f["wins"]; e["losses"] += r * f["losses"]; e["entries"] += r
        e["games_raw"] += f["wins"] + f["losses"]; e["recent"] += recent
    for m in f.get("mons") or []:               # team sheet known: results of each item (detail of the Pokémon tab)
        if m.get("item"):
            e = item_field[(m["species"], m["item"])]
            e[0] += r * f["wins"]; e[1] += r * f["losses"]; e[2] += f["wins"] + f["losses"]
n_entries = len(D["field"])
n_entries_w = sum(recency(f.get("date")) * (OFFICIAL_BONUS if f["event"] in OFFICIAL_EVENTS else 1.0) for f in D["field"])
success = {}
for s, e in field.items():
    g = e["wins"] + e["losses"]
    wr = (e["wins"] + PRIOR_GAMES / 2) / (g + PRIOR_GAMES)
    success[s] = wr / 0.5


# ---------------------------------------------------------------- Victory Road's Metagame and Megas tables
# For each VR event, the usage and game win rate of every Pokémon and every Mega (a Pokémon holding its own Mega
# Stone), as VR's own Metagame / Megas pages show them (scripts/collect.py rebuilds them from the event page).
# Pump trusts these more than the rest: they get their own weight in the success of a Pokémon (config.json
# weighting.vr_metagame: share of the success taken from them), and a Mega's own results replace its species' for
# the Pokémon that holds its stone. Recency-weighted like the rest; an event still running is left out until it is over.
VR_SHARE = float(W.get("vr_metagame", 0.6))
vr_events, vr_sp, vr_mega, vr_teams_w = [], {}, {}, 0.0
for ev in D.get("vr_metagame", []):
    if not ev.get("finished"):  # still running: its tables move every round, it counts once it is over
        continue
    r = recency(ev["date"])
    if r <= 0 or not ev.get("teams"):
        continue
    vr_teams_w += r * ev["teams"]
    vr_events.append({"event": ev["event"], "date": ev["date"], "teams": ev["teams"], "finished": bool(ev.get("finished")),
                      "rounds_played": ev.get("rounds_played"), "weight": round(r, 3)})
    for table, out in ((ev["species"], vr_sp), (ev["megas"], vr_mega)):
        for name, (n, w, l) in table.items():
            e = out.setdefault(clean_species(name) if table is ev["species"] else name, {"teams": 0.0, "wins": 0.0, "losses": 0.0, "games_raw": 0})
            e["teams"] += r * n; e["wins"] += r * w; e["losses"] += r * l; e["games_raw"] += w + l


def vr_succ(e):
    return ((e["wins"] + PRIOR_GAMES / 2) / (e["wins"] + e["losses"] + PRIOR_GAMES)) / 0.5


def blend(field_s, vr_e):
    return math.exp((1 - VR_SHARE) * math.log(field_s) + VR_SHARE * math.log(vr_succ(vr_e))) if vr_e else field_s


field_success = dict(success)
for s_ in set(success) | set(vr_sp):
    success[s_] = blend(field_success.get(s_, 1.0), vr_sp.get(s_))


def mon_success(m):
    mg = mega_form(m["species"], m.get("item"))
    if mg and mg in vr_mega:  # the Mega's own VR results instead of its species'
        return blend(field_success.get(m["species"], 1.0), vr_mega[mg])
    return success.get(m["species"], 1.0)


def team_success(mons):
    vals = [mon_success(m) for m in mons]
    gm = math.exp(sum(math.log(v) for v in vals) / len(vals))
    return gm ** 2


# ---------------------------------------------------------------- team weights
def weight(t):
    s = team_success(t["mons"]) * recency(t.get("date"))
    if t["source"] == "vgcpastes":
        return (W["vgcpastes_with_result"] if (t.get("rank_text") or t.get("event")) else W["vgcpastes_no_result"]) * s
    ev = math.log(max(t["players"], 8)) / math.log(1000) * (OFFICIAL_BONUS if t["kind"] == "official" else 1.0)
    pl = max(0.25, 1 - 0.15 * math.log2(t["rank"]))
    rec = ((t["wins"] + 1) / (t["wins"] + t["losses"] + 2)) / 0.5
    return ev * pl * rec * s


# ---------------------------------------------------------------- stat point spreads (Champions: 66 total, 32 max)
spread_by = collections.defaultdict(collections.Counter)
for t in D["teams"]:
    for m in t["mons"]:
        if m.get("evs"):
            sp = tuple(m["evs"].get(st, 0) for st in STATS)
            spread_by[(m["species"], m["nature"])][sp] += 1
            spread_by[(m["species"], None)][sp] += 1


def default_spread(m):
    plus, minus = NATURES.get(m["nature"], (None, None))
    physical = sum(1 for mv in m["moves"] if mv in PHYS) >= sum(1 for mv in m["moves"] if mv in SPEC)
    atk = "atk" if physical else "spa"
    if plus == "spe":
        return {"hp": 2, atk: 32, "spe": 32}
    if minus == "spe":  # Trick Room
        return {"hp": 32, atk: 32, "def": 2}
    if plus in ("def", "spd"):
        other = "spd" if plus == "def" else "def"
        return {"hp": 32, plus: 32, other: 2}
    return {"hp": 2, atk: 32, "spe": 32}


# coarse physical / special move hint lists for the fallback only (the simulator knows the real categories)
PHYS = set("""Close Combat,Dire Claw,Rock Slide,Fake Out,Flare Blitz,Darkest Lariat,Wood Hammer,Grassy Glide,High Horsepower,U-turn,
Kowtow Cleave,Sucker Punch,Iron Head,Low Kick,Earthquake,Stomping Tantrum,Dragon Claw,Wave Crash,Last Respects,Flip Turn,Aqua Jet,
Brave Bird,Double-Edge,Close Combat,Extreme Speed,Gunk Shot,Knock Off,Play Rough,Spirit Break,Body Press,Liquidation,Order Up,
Throat Chop,Bullet Punch,Zen Headbutt,Ice Spinner,Triple Axel,Icicle Crash,Drill Run,Iron Head,Headlong Rush,Poltergeist,
Shadow Sneak,Phantom Force,Outrage,Scale Shot,Dragon Darts,Leaf Blade,Power Whip,Crunch,Bite,Stone Edge,Accelerock,Psychic Fangs,
Supercell Slam,Wild Charge,Volt Tackle,Thunder Punch,Ice Punch,Fire Punch,Drain Punch,Mach Punch,Jet Punch,Sacred Sword,X-Scissor,
First Impression,Leech Life,Lunge,Bulldoze,Tera Blast,Facade,Rapid Spin,Mortal Spin,Temper Flare,Raging Bull,Bitter Blade,Kowtow Cleave""".replace("\n", "").split(","))
SPEC = set("""Shadow Ball,Sludge Bomb,Clanging Scales,Aura Sphere,Hyper Voice,Moonblast,Dazzling Gleam,Heat Wave,Weather Ball,Scorching Sands,
Draco Meteor,Electro Shot,Flash Cannon,Make It Rain,Thunderbolt,Power Gem,Hurricane,Muddy Water,Blizzard,Freeze-Dry,Ice Beam,
Armor Cannon,Expanding Force,Psychic,Zap Cannon,Focus Blast,Thunder,Volt Switch,Earth Power,Overheat,Fire Blast,Flamethrower,
Energy Ball,Giga Drain,Leaf Storm,Matcha Gotcha,Hydro Pump,Surf,Water Spout,Eruption,Magma Storm,Dragon Pulse,Draco Meteor,
Psyshock,Psychic Noise,Sludge Wave,Dark Pulse,Snarl,Bug Buzz,Air Slash,Bleakwind Storm,Discharge,Parabolic Charge,Mystical Fire,
Alluring Voice,Draining Kiss,Luster Purge,Mist Ball,Hex,Infernal Parade,Tachyon Cutter,Fickle Beam,Dynamax Cannon,Stored Power,
Sparkling Aria,Glare,Snipe Shot,Pollen Puff,Burning Jealousy,Lava Plume,Boomburst,Terrain Pulse,Ominous Wind,Chilling Water,
Hyper Beam,Psycho Boost,Torch Song,Blood Moon,Esper Wing,Fleur Cannon""".replace("\n", "").split(","))


def fill_spread(m):
    if m.get("evs"):
        return dict(m["evs"]), "paste"
    for key in ((m["species"], m["nature"]), (m["species"], None)):
        if spread_by.get(key):
            sp = spread_by[key].most_common(1)[0][0]
            return {st: v for st, v in zip(STATS, sp) if v}, "meta"
    return default_spread(m), "default"


def to_paste(mons):
    out = []
    for m in mons:
        head = m["species"] + (f" ({m['gender']})" if m.get("gender") and m["species"] not in ("Basculegion-F",) else "")
        if m.get("item"):
            head += f" @ {m['item']}"
        lines = [head]
        if m.get("ability"):
            lines.append(f"Ability: {m['ability']}")
        lines.append("Level: 50")
        sp = m["spread"]
        if sp:
            lines.append("EVs: " + " / ".join(f"{v} {STAT_LABEL[k]}" for k, v in sp.items() if v))
        if m.get("nature"):
            lines.append(f"{m['nature']} Nature")
        lines += [f"- {mv}" for mv in m["moves"]]
        out.append("\n".join(lines))
    return "\n\n".join(out)


# ---------------------------------------------------------------- archetypes
WEATHER = {"Drizzle": "Rain", "Drought": "Sun", "Sand Stream": "Sand", "Snow Warning": "Snow", "Orichalcum Pulse": "Sun"}
MEGA_WEATHER = {"Charizardite Y": "Sun", "Tyranitarite": "Sand", "Froslassite": "Snow"}


def archetype(mons):
    sp = {m["species"] for m in mons}
    moves = collections.Counter(mv for m in mons for mv in m["moves"])
    tags = []
    for m in mons:
        w = WEATHER.get(m.get("ability")) or MEGA_WEATHER.get(m.get("item"))
        if w and w not in tags:
            tags.append(w)
    if any(s.startswith("Tatsugiri") for s in sp) and "Dondozo" in sp:
        tags.append("Dozo-Giri")
    if moves["Trick Room"]:
        tags.append("Trick Room")
    if moves["Tailwind"]:
        tags.append("Tailwind")
    if moves["Perish Song"]:
        tags.append("Perish")
    if any(m.get("ability") == "Psychic Surge" for m in mons):
        tags.append("Psychic Terrain")
    mega = [m["species"] for m in mons if m.get("item", "").endswith("ite") or re.search(r"ite [XYZ]$", m.get("item", ""))]
    core = (mega[0] if mega else max(mons, key=lambda m: success.get(m["species"], 1))["species"])
    return core, tags


# ---------------------------------------------------------------- build
merged = {}
for t in D["teams"]:
    t["weight"] = weight(t)
    k = tuple(sorted((key_species(m["species"]), m.get("item", "")) for m in t["mons"]))
    if k in merged:
        base = merged[k]
        base["weight"] += t["weight"]
        base["sources"].append({kk: t.get(kk) for kk in ("id", "source", "event", "player", "rank", "wins", "losses", "paste_url", "rank_text")})
        if t["source"] == "vgcpastes":  # borrow exact stat points
            byname = {key_species(m["species"]): m for m in t["mons"]}
            for m in base["mons"]:
                src = byname.get(key_species(m["species"]))
                if src and src.get("evs") and not m.get("evs"):
                    m["evs"] = src["evs"]
        continue
    t = dict(t)
    t["sources"] = [{kk: t.get(kk) for kk in ("id", "source", "event", "player", "rank", "wins", "losses", "paste_url", "rank_text")}]
    merged[k] = t

teams = []
for t in merged.values():
    if len(t["mons"]) != 6:
        continue
    origins = collections.Counter()
    for m in t["mons"]:
        m["spread"], o = fill_spread(m)
        origins[o] += 1
    core, tags = archetype(t["mons"])
    best = min(t["sources"], key=lambda s: (s["source"] == "vgcpastes", s.get("rank") or 999))
    teams.append({
        "id": t["id"], "weight": round(t["weight"], 4), "core": core, "tags": tags,
        "label": core + (" " + " / ".join(tags[:2]) if tags else ""),
        "species": [m["species"] for m in t["mons"]], "items": [m.get("item", "") for m in t["mons"]],
        "player": best.get("player"), "event": best.get("event") or "VGCPastes", "rank": best.get("rank"),
        "date": max(str(x.get("date") or "") for x in [t]), "age_days": age_days(t.get("date")),
        "record": f"{best['wins']}-{best['losses']}" if best.get("wins") is not None else None,
        "sources": t["sources"], "spread_origin": dict(origins), "paste": to_paste(t["mons"]),
        "mons": [{k: m.get(k) for k in ("species", "item", "ability", "nature", "moves", "spread")} for m in t["mons"]],
    })
# ---------------------------------------------------------------- temporary pool after a regulation change
REG = CFG["regulation"]
CO = CFG.get("carry_over", {})
n_events_now = len({t["event"] for t in D["teams"] if t["source"] != "vgcpastes"})
carried = 0
prev_reg = REG.get("previous")
archive = ROOT / "data" / "archive" / f"meta_{prev_reg}.json" if prev_reg else None
temporary = bool(archive and archive.exists() and n_events_now < CO.get("until_events", 3))
if temporary:
    old = json.loads(archive.read_text(encoding="utf-8"))
    fade = CO.get("weight", 0.6) * (1 - n_events_now / CO.get("until_events", 3))
    own = {tuple(sorted(x["species"])) for x in teams}
    for ot in old["teams"][: CO.get("teams", 60)]:
        if tuple(sorted(ot["species"])) in own:
            continue
        ot = dict(ot, weight=round(ot["weight"] * fade, 4), carryover=prev_reg, id="prev-" + str(ot["id"]),
                  event=f"Reg {prev_reg}: {ot.get('event')}", tags=ot.get("tags", []))
        teams.append(ot)
        carried += 1
    print(f"Temporary pool: {carried} top teams kept from Reg {prev_reg} ({n_events_now}/{CO.get('until_events', 3)} new events so far)")

teams.sort(key=lambda t: -t["weight"])
total_w = sum(t["weight"] for t in teams)
prev_rank = (BASE or {}).get("teams", {})
for i, t in enumerate(teams, 1):
    t["meta_share"] = round(100 * t["weight"] / total_w, 3)
    t["meta_rank"] = i
    t["prev_rank"] = prev_rank.get(t["id"])
    t["is_new"] = BASE is not None and t["id"] not in prev_rank

# species table: field results + weighted usage + common sets
usage = collections.Counter()
sets = collections.defaultdict(lambda: {k: collections.Counter() for k in ("item", "ability", "nature", "moves", "spread")})
for t in teams:
    for m in t["mons"]:
        s = m["species"]
        usage[s] += t["weight"]
        S = sets[s]
        S["item"][m["item"]] += t["weight"]; S["ability"][m["ability"]] += t["weight"]; S["nature"][m["nature"]] += t["weight"]
        for mv in m["moves"]:
            S["moves"][mv] += t["weight"]
        S["spread"][json.dumps(m["spread"], sort_keys=True)] += t["weight"]
prev_usage = (BASE or {}).get("pokemon", {})

# Usage trend over the last 15 days: for every event of those days (16 players or more, all sources), the share of
# its players who brought the Pokémon; a straight line through them (weighted by the event's players) gives the change
# in points over 15 days. Needs events on at least 2 days, 5 days apart or more.
TREND_DAYS = 15
_ev_n, _ev_sp, _ev_age = collections.Counter(), collections.defaultdict(collections.Counter), {}
for f in D["field"]:
    a = age_days(f.get("date"))
    if a is None or a > TREND_DAYS or not f.get("species"):
        continue
    k = (f["event"], f["date"])
    _ev_n[k] += 1; _ev_age[k] = a
    for sp_ in set(clean_species(x) for x in f["species"]):
        _ev_sp[k][sp_] += 1
_trend_events = [k for k in _ev_n if _ev_n[k] >= 16]


def usage_trend(species):
    pts = [(-_ev_age[k], 100 * _ev_sp[k][species] / _ev_n[k], _ev_n[k]) for k in _trend_events]
    ages = [x for x, _, _ in pts]
    if len(set(ages)) < 2 or max(ages) - min(ages) < 5:
        return None
    W = sum(w for _, _, w in pts)
    mx = sum(x * w for x, _, w in pts) / W; my = sum(y * w for _, y, w in pts) / W
    var = sum(w * (x - mx) ** 2 for x, _, w in pts)
    return round(TREND_DAYS * sum(w * (x - mx) * (y - my) for x, y, w in pts) / var, 2) if var else None


def item_wr(species, item):
    """[win rate shrunk like the species', games] of the players who brought this Pokémon with this item."""
    w, l, g = item_field.get((species, item), (0, 0, 0))
    return [round(100 * (w + PRIOR_GAMES / 2) / (w + l + PRIOR_GAMES), 1), g] if g else [None, 0]

def vr_cols(name, table=None):
    """Victory Road columns: weighted share of VR teams that brought it, game win rate (shrunk like the field's)."""
    e = (table or vr_sp).get(name)
    if not e or not vr_teams_w:
        return {"vr_usage": None, "vr_win_rate": None, "vr_games": 0}
    return {"vr_usage": round(100 * e["teams"] / vr_teams_w, 2),
            "vr_win_rate": round(100 * (e["wins"] + PRIOR_GAMES / 2) / (e["wins"] + e["losses"] + PRIOR_GAMES), 1),
            "vr_raw_win_rate": round(100 * e["wins"] / (e["wins"] + e["losses"]), 1) if e["wins"] + e["losses"] else None,
            "vr_games": e["games_raw"]}


pokemon = []
for s in usage:
    e = field.get(s, {"wins": 0, "losses": 0, "entries": 0, "games_raw": 0, "recent": 0})
    g = e["wins"] + e["losses"]
    tot = usage[s]

    def top(c, n):
        z = sum(c.values()) or 1
        return [[k, round(100 * v / z, 1)] for k, v in c.most_common(n) if k]
    pokemon.append({
        "species": s, "weighted_usage": round(100 * usage[s] / total_w, 2),
        "prev_weighted_usage": prev_usage.get(s),
        "trend_15d": usage_trend(s),
        "field_usage": round(100 * e["entries"] / n_entries_w, 2) if n_entries_w else 0, "games": e["games_raw"],
        "last7_usage": round(100 * e["recent"] / n_recent, 2) if n_recent else None,
        "raw_win_rate": round(100 * e["wins"] / g, 1) if g else None,
        "win_rate": round(100 * (e["wins"] + PRIOR_GAMES / 2) / (g + PRIOR_GAMES), 1),
        **vr_cols(s),
        "items": [i + item_wr(s, i[0]) for i in top(sets[s]["item"], 8)], "abilities": top(sets[s]["ability"], 3), "natures": top(sets[s]["nature"], 4),
        "moves": [[k, round(100 * v / tot, 1)] for k, v in sets[s]["moves"].most_common(16)],
        "spreads": [[json.loads(k), round(100 * v / tot, 1)] for k, v in sets[s]["spread"].most_common(4)],
    })
pokemon.sort(key=lambda p: -p["weighted_usage"])

events = {}
for t in D["teams"]:
    if t["source"] != "vgcpastes":
        e = events.setdefault(t["event"], {"name": t["event"], "source": t["source"], "kind": t["kind"], "date": t["date"],
                                           "players": t["players"], "top_teams": 0, "recency": round(recency(t["date"]), 3)})
        e["top_teams"] += 1
prev_events = set((BASE or {}).get("events", []))
for e in events.values():
    e["is_new"] = BASE is not None and e["name"] not in prev_events
out = {
    "generated": D["generated"], "built": datetime.datetime.now().strftime("%Y-%m-%d %H:%M"), "format": D["format"],
    "regulation": CFG["regulation"], "weighting": W, "official_bonus": OFFICIAL_INFO, "excluded_events": CFG["sources"].get("exclude_events", []),
    "events": sorted(events.values(), key=lambda e: e["date"], reverse=True),
    "field_players": n_entries,
    "pool": {"teams": len(teams), "temporary": temporary, "carried_over": carried, "previous_regulation": prev_reg,
             "new_events": n_events_now, "full_after_events": CO.get("until_events", 3)},
    "teams": teams, "pokemon": pokemon, "baseline": BASE,
    "victory_road": {"share": VR_SHARE, "events": vr_events,
                     "megas": sorted([{"mega": k, **vr_cols(k, vr_mega)} for k in vr_mega], key=lambda x: -(x["vr_usage"] or 0))},
    # icons on the page: item -> slot in Showdown's item sprite sheet, move -> type
    "icons": {"items": {k: ITEM_SPRITE[k] for k in {i[0] for p in pokemon for i in p["items"]} | {m.get("item") for t in teams for m in t["mons"]} if k in ITEM_SPRITE},
              "moves": {k: MOVE_TYPE[k] for k in {i[0] for p in pokemon for i in p["moves"]} | {mv for t in teams for m in t["mons"] for mv in m["moves"]} if k in MOVE_TYPE}},
}
(ROOT / "data" / "meta.json").write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
# real matches with both full teams (stat points filled like meta teams): engine/train.js checks the AI against them
teams_by_key = {}
for f in D["field"]:
    if f.get("key") and f.get("mons") and len(f["mons"]) == 6:
        ms = [dict(m) for m in f["mons"]]
        for m in ms:
            m["spread"], _ = fill_spread(m)
        teams_by_key[f["key"]] = to_paste(ms)
real = [[m["a"], m["b"], m["winner"], m["date"]] for m in D.get("matches", [])
        if m["a"] in teams_by_key and m["b"] in teams_by_key and m.get("winner")]
used = {k for m in real for k in m[:2]}
(ROOT / "data" / "matches.json").write_text(json.dumps({"teams": {k: v for k, v in teams_by_key.items() if k in used}, "matches": real},
                                                       ensure_ascii=False), encoding="utf-8")
print(f"{len(real)} real matches with both teams -> data/matches.json")

# archive of this regulation's pool (without carried-over teams): the temporary pool of the next regulation
(ROOT / "data" / "archive").mkdir(exist_ok=True)
own_pool = dict(out, teams=[t for t in teams if not t.get("carryover")])
(ROOT / "data" / "archive" / f"meta_{REG['name']}.json").write_text(json.dumps(own_pool, ensure_ascii=False), encoding="utf-8")
print(f"{len(teams)} teams in the pool (from {len(D['teams'])}; {carried} carried over from the previous regulation), "
      f"{len(pokemon)} species, field {n_entries} players")
for t in teams[:12]:
    print(f"  #{t['meta_rank']:>3} {t['meta_share']:5.2f}%  {t['label']:<34} {', '.join(t['species'])}  [{t['player']}, {t['event']} #{t['rank']}]")
print("Top species by weighted usage (field win rate):")
for p in pokemon[:20]:
    print(f"  {p['species']:<18} {p['weighted_usage']:5.1f}%  field {p['field_usage']:5.1f}%  WR {p['win_rate']}%  ({p['games']} games)")

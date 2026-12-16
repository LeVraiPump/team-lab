"""How much more should an official tournament count than an online one?

    python scripts/official_weight.py          (writes data/official_weight.json, read by build_meta.py)

Main test: predict the real matches of each online tournament (data/matches.json, both teams known) from how
well each Pokémon did elsewhere: in the official events, and in the other online events (the tournament being
predicted is always left out). The two sources are mixed with a weight w for every official result; the w that
predicts best is how many online results one official result is worth. The range comes from a bootstrap on
the online tournaments.

Also reported (descriptive): how "experimental" the top 32 of each kind of event is (Pokémon that are rare in
the other kind of event, distinct Pokémon per team).
"""
import json
import math
import random
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
D = json.loads((ROOT / "data" / "teams.json").read_text(encoding="utf-8"))
MT = json.loads((ROOT / "data" / "matches.json").read_text(encoding="utf-8"))
OFFICIAL = {t["event"] for t in D["teams"] if t.get("kind") == "official"}
if not OFFICIAL:  # nothing to measure: build_meta.py uses official_bonus_prior
    (ROOT / "data" / "official_weight.json").unlink(missing_ok=True)
    print("No official event in the pool yet: the official weight stays at official_bonus_prior.")
    sys.exit(0)
PRIOR = 8.0  # pseudo-games per Pokémon (shrinks small samples to 50%)


def species_of(paste):
    out = []
    for block in paste.strip().split("\n\n"):
        name = block.strip().split("\n")[0].split(" @ ")[0].strip()
        if "(" in name:  # "Nick (Species) (M)"
            parts = [p.strip(" )") for p in name.split("(")[1:]]
            name = next((p for p in parts if p not in ("M", "F")), name)
        out.append(name.replace("-Mega", ""))
    return out


# ------------------------------------------------------------------ records per Pokémon, by event
rec = defaultdict(lambda: defaultdict(lambda: [0.0, 0.0]))  # event -> species -> [wins, losses]
for f in D["field"]:
    for s in set(f["species"]):
        rec[f["event"]][s][0] += f["wins"]
        rec[f["event"]][s][1] += f["losses"]
online_events = [e for e in rec if e not in OFFICIAL]

key_event = {}
for f in D["field"]:
    if f.get("key"):
        key_event[f["key"]] = f["event"]
team_species = {k: species_of(p) for k, p in MT["teams"].items()}
by_event = defaultdict(list)
for a, b, w, _ in MT["matches"]:
    ev = key_event.get(a)
    if ev and ev not in OFFICIAL:
        by_event[ev].append((team_species[a], team_species[b], 1 if w == "a" else 0))


def strengths(w_off, leave_out):
    tot = defaultdict(lambda: [0.0, 0.0])
    for ev, sp in rec.items():
        if ev == leave_out:
            continue
        m = w_off if ev in OFFICIAL else 1.0
        for s, (wi, lo) in sp.items():
            tot[s][0] += m * wi
            tot[s][1] += m * lo
    return {s: math.log((wi + PRIOR) / (lo + PRIOR)) for s, (wi, lo) in tot.items()}


def features(w_off, events):
    """(x, y) per match: x = sum of strengths of A - sum of B."""
    out = []
    for ev in events:
        st = strengths(w_off, ev)
        for A, B, y in by_event[ev]:
            out.append((sum(st.get(s, 0) for s in A) - sum(st.get(s, 0) for s in B), y))
    return out


def best_loss(xy):
    """Log-loss with the best scale beta (golden search): only the ranking information of the strengths counts."""
    def loss(beta):
        l = 0.0
        for x, y in xy:
            p = 1 / (1 + math.exp(-beta * x))
            p = min(max(p, 1e-6), 1 - 1e-6)
            l -= math.log(p) if y else math.log(1 - p)
        return l / len(xy)
    a, b = 0.0, 3.0
    g = (math.sqrt(5) - 1) / 2
    for _ in range(40):
        c, d = b - g * (b - a), a + g * (b - a)
        if loss(c) < loss(d):
            b = d
        else:
            a = c
    return loss((a + b) / 2)


GRID = [0, 0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 20]

# ------------------------------------------------------------------ mirror: predict the official matches
# Official players are split in two halves at random. Strengths come from the records of half 1 (official,
# weight w) + every online event; they predict the matches between two players of half 2 only (no leakage:
# those games are in no record used). Repeated over several random splits.
off_matches = []
key_rec = {}
for f in D["field"]:
    if f.get("key") and f["event"] in OFFICIAL:
        key_rec[f["key"]] = f
for a, b, w, _ in MT["matches"]:
    if key_event.get(a) in OFFICIAL and a in key_rec and b in key_rec:
        off_matches.append((a, b, 1 if w == "a" else 0))
online_tot = defaultdict(lambda: [0.0, 0.0])
for ev, sp in rec.items():
    if ev not in OFFICIAL:
        for s_, (wi, lo) in sp.items():
            online_tot[s_][0] += wi
            online_tot[s_][1] += lo


def mirror_xy(w_off, half1):
    tot = defaultdict(lambda: [0.0, 0.0])
    for s_, (wi, lo) in online_tot.items():
        tot[s_][0] += wi
        tot[s_][1] += lo
    for k in half1:
        f = key_rec[k]
        for s_ in set(f["species"]):
            tot[s_][0] += w_off * f["wins"]
            tot[s_][1] += w_off * f["losses"]
    st = {s_: math.log((wi + PRIOR) / (lo + PRIOR)) for s_, (wi, lo) in tot.items()}
    out = []
    for a, b, y in off_matches:
        if a in half1 or b in half1:
            continue
        out.append((sum(st.get(x, 0) for x in team_species[a]) - sum(st.get(x, 0) for x in team_species[b]), y))
    return out


def mirror(splits):
    keys = sorted(key_rec)
    tot = {w: 0.0 for w in GRID}
    bests = []
    rnd = random.Random(11)
    for _ in range(splits):
        half1 = set(rnd.sample(keys, len(keys) // 2))
        ls = {w: best_loss(mirror_xy(w, half1)) for w in GRID}
        bests.append(min(ls, key=ls.get))
        for w in GRID:
            tot[w] += ls[w] / splits
    return min(tot, key=tot.get), tot, sorted(bests)


def optimum(events):
    losses = {w: best_loss(features(w, events)) for w in GRID}
    return min(losses, key=losses.get), losses


def main():
    events = [e for e in online_events if by_event[e]]
    n = sum(len(by_event[e]) for e in events)
    print(f"Predicting {n} real games of {len(events)} online events; official events: {', '.join(OFFICIAL)}")
    w_best, losses = optimum(events)
    base = losses[0]
    for w in GRID:
        print(f"  official result worth {w:>5} online results: log-loss {losses[w]:.5f}  ({(base - losses[w]) * 1e3:+.2f} vs ignoring official)")
    # bootstrap over online events (each resample re-fits w)
    random.seed(7)
    boots = []
    for _ in range(int(sys.argv[1]) if len(sys.argv) > 1 else 30):
        sample = [random.choice(events) for _ in events]
        boots.append(optimum(sample)[0])
    boots.sort()
    lo, hi = boots[int(0.1 * len(boots))], boots[int(0.9 * len(boots)) - 1]
    print(f"Best: {w_best} (80% range over resampled events: {lo} to {hi})")

    print(f"Mirror: predicting the official games between players of one half, from the other half + all online events")
    m_best, m_losses, m_bests = mirror(10)
    for w in GRID:
        print(f"  official result worth {w:>5} online results: log-loss {m_losses[w]:.5f}  ({(m_losses[0] - m_losses[w]) * 1e3:+.2f} vs ignoring official)")
    print(f"Best: {m_best} (per split: {m_bests})")

    # descriptive: how experimental each kind of event is
    def usage(official):
        u, teams = defaultdict(int), 0
        for t in D["teams"]:
            if t.get("source") == "vgcpastes" or not t.get("event"):
                continue
            if (t["event"] in OFFICIAL) != official:
                continue
            teams += 1
            for m in t["mons"]:
                u[m["species"]] += 1
        return u, teams
    uo, no = usage(True)
    un, nn = usage(False)
    def rare_share(u_self, n_self, u_other, n_other):
        rare = [s for s in u_self if u_other.get(s, 0) / max(n_other, 1) < 0.02]
        return sum(u_self[s] for s in rare) / (6 * n_self), len(u_self) / n_self
    ro, _ = rare_share(uo, no, un, nn)
    rn, _ = rare_share(un, nn, uo, no)
    # distinct Pokémon among 32 teams (online: average over random sets of 32 top-32 teams, same sample size)
    on_teams = [t for t in D["teams"] if t.get("event") and t.get("source") != "vgcpastes" and t["event"] not in OFFICIAL]
    off_teams = [t for t in D["teams"] if t.get("event") in OFFICIAL]
    do = len({m["species"] for t in off_teams for m in t["mons"]})
    r = random.Random(3)
    dn = sum(len({m["species"] for t in r.sample(on_teams, len(off_teams)) for m in t["mons"]}) for _ in range(200)) / 200
    print(f"Top-32 teams: official {no}, online {nn}")
    print(f"  slots on Pokémon rare (<2%) in the other kind: official {ro:.1%}, online {rn:.1%}")
    print(f"  distinct Pokémon in {len(off_teams)} top teams: official {do}, online {dn:.1f} (average of random sets of {len(off_teams)})")

    out = {"measured": m_best, "best": w_best, "range": [lo, hi], "losses": {str(k): v for k, v in losses.items()},
           "games": n, "mirror": {"best": m_best, "per_split": m_bests, "losses": {str(k): v for k, v in m_losses.items()}, "games": len(off_matches)}, "online_events": len(events), "official_events": sorted(OFFICIAL),
           "rare_slots": {"official": ro, "online": rn}, "distinct_per_team": {"official": do, "online": dn}}
    (ROOT / "data" / "official_weight.json").write_text(json.dumps(out, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()

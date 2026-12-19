"""Official spellings for items, moves, abilities and natures, read from the bundled Showdown data.

Sources write names by hand: "life orb", "Heatwave", "Schorching Sands", "King�s Rock", or a bare "Charizardite"
for a Pokémon with two Mega Stones. `clean_mon` maps each to the Showdown name (same id, else a close spelling)
and picks X or Y for a bare stone from the set's moves (physical moves -> the Mega with the higher Attack).
"""
import difflib, re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "vendor" / "pokemon-showdown" / "dist" / "data"


def to_id(s):
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def _entries(fname):
    """{id: block text} for each top-level entry of a dist/data/*.js file."""
    p = DATA / fname
    if not p.exists():
        return {}
    text = p.read_text(encoding="utf-8")
    return {m.group(1): m.group(2) for m in re.finditer(r"\n  \"?([a-z0-9]+)\"?: \{\n([\s\S]*?)\n  \}", text)}


def _names(blocks):
    out = {}
    for i, b in blocks.items():
        m = re.search(r'^    name: "([^"]+)"', b, re.M)
        if m:
            out[i] = m.group(1)
    return out


_ITEMS = _entries("items.js")
_MOVES = _entries("moves.js")
ITEMS, MOVES = _names(_ITEMS), _names(_MOVES)
ABILITIES, NATURES = _names(_entries("abilities.js")), _names(_entries("natures.js"))
MOVE_CAT = {i: (re.search(r'category: "(\w+)"', b) or [None, None])[1] for i, b in _MOVES.items()}
# for the page: item icon = slot in Showdown's itemicons-sheet.png, move icon = its type
ITEM_SPRITE = {ITEMS[i]: int(m.group(1)) for i, b in _ITEMS.items() if i in ITEMS and (m := re.search(r"spritenum: (\d+)", b))}
MOVE_TYPE = {MOVES[i]: m.group(1) for i, b in _MOVES.items() if i in MOVES and (m := re.search(r'^    type: "(\w+)"', b, re.M))}

# bare stone id ("charizardite") -> its X / Y / Z variants, with the Mega's Attack and Sp. Atk
_DEX = _entries("pokedex.js")
_STATS = {}
for b in _DEX.values():
    n = re.search(r'^    name: "([^"]+)"', b, re.M)
    s = re.search(r"baseStats: \{ hp: \d+, atk: (\d+), def: \d+, spa: (\d+)", b)
    if n and s:
        _STATS[n.group(1)] = (int(s.group(1)), int(s.group(2)))
STONE_VARIANTS = {}
for i, b in _ITEMS.items():
    m = re.match(r"(.+?)([xyz])$", i)
    mega = re.search(r'megaStone: \{ "[^"]+": "([^"]+)"', b)
    if m and mega and i in ITEMS:
        STONE_VARIANTS.setdefault(m.group(1), []).append((ITEMS[i], _STATS.get(mega.group(1), (0, 0))))


# Mega Stone -> {holder species: Mega form} ("Raichunite Y" -> {"Raichu": "Raichu-Mega-Y"}): a Pokémon is a Mega when it
# holds its own stone (Victory Road's rule on its Megas page)
MEGA_OF_STONE = {}
for i, b in _ITEMS.items():
    ms = re.search(r"megaStone: \{([^}]*)\}", b)
    if ms and i in ITEMS:
        MEGA_OF_STONE[ITEMS[i]] = dict(re.findall(r'"([^"]+)": "([^"]+)"', ms.group(1)))


def mega_form(species, item):
    """The Mega form when this Pokémon holds its own Mega Stone, else None."""
    return MEGA_OF_STONE.get(_canon(item, ITEMS) if item else "", {}).get(species)


# Mega form written as the species ("Charizard-Mega-Y", "Tatsugiri-Curly-Mega") -> the Pokémon brought to the game
MEGA_BASE = {}
for b in _DEX.values():
    n, base, forme = (re.search(rf'^    {k}: "([^"]+)"', b, re.M) for k in ("name", "baseSpecies", "forme"))
    if n and base and forme and "Mega" in forme.group(1):
        rest = re.sub(r"-?Mega(-[XYZ])?-?", "", forme.group(1))
        MEGA_BASE[n.group(1)] = base.group(1) + ("-" + rest if rest else "")
MEGA_BASE["Floette-Mega"] = "Floette-Eternal"  # Mega Floette comes from the Eternal Flower form

# legal abilities of each Pokémon (before Mega Evolution): a set written with its Mega's ability gets its own back
SPECIES_ABILITIES = {}
for b in _DEX.values():
    n, a = re.search(r'^    name: "([^"]+)"', b, re.M), re.search(r'^    abilities: \{([^}]*)\}', b, re.M)
    if n and a:
        SPECIES_ABILITIES[n.group(1)] = re.findall(r'"([^"]+)"', a.group(1))
for _mega, _base in list(MEGA_BASE.items()):          # "Tatsugiri-Curly" is plain Tatsugiri in Showdown
    if _base not in SPECIES_ABILITIES:
        MEGA_BASE[_mega] = _base.split("-")[0]


def clean_species(name, item=""):
    name = (name or "").strip()
    if name == "Floette" and to_id(item) == "floettite":
        return "Floette-Eternal"
    return MEGA_BASE.get(name, name)


def legal_ability(species, ability):
    """True when the ability is one the Pokémon can have before Mega Evolving (unknown Pokémon: accepted)."""
    legal = SPECIES_ABILITIES.get(species)
    return not legal or ability in legal


# typos too far from the real name for the fuzzy match below (seen in the sources)
TYPOS = {"leftores": "leftovers"}


def _canon(name, table):
    if not name or not table:
        return (name or "").strip()
    i = TYPOS.get(to_id(name), to_id(name))
    if i in table:
        return table[i]
    close = difflib.get_close_matches(i, table.keys(), n=1, cutoff=0.85)
    return table[close[0]] if close else name.strip()


def clean_mon(m):
    """Return the mon dict with official names (the input is not changed)."""
    m = dict(m)
    m["species"] = clean_species(m.get("species"), m.get("item"))
    m["moves"] = [_canon(x, MOVES) for x in m.get("moves") or [] if x]
    m["ability"] = _canon(m.get("ability"), ABILITIES)
    m["nature"] = _canon(m.get("nature"), NATURES)
    item = m.get("item") or ""
    variants = STONE_VARIANTS.get(to_id(item))
    if variants and to_id(item) not in ITEMS:
        phys = sum(MOVE_CAT.get(to_id(x)) == "Physical" for x in m["moves"])
        spec = sum(MOVE_CAT.get(to_id(x)) == "Special" for x in m["moves"])
        item = max(variants, key=lambda v: phys * v[1][0] + spec * v[1][1])[0]
    m["item"] = _canon(item, ITEMS)
    return m


if __name__ == "__main__":
    print(len(ITEMS), len(MOVES), len(ABILITIES), len(NATURES), "stones:", {k: [v[0] for v in vs] for k, vs in STONE_VARIANTS.items()})
    for t in [{"item": "Charizardite", "moves": ["Heatwave", "Weather Ball", "Schorching Sands", "Protect"], "ability": "Blaze", "nature": "modest"},
              {"item": "charizardite", "moves": ["Flare Blitz", "Dragon Claw", "Dragon Dance", "Protect"]},
              {"item": "King�s Rock", "moves": ["Freeze Dry", "U-Turn"], "ability": " Storm Drain", "nature": "timid"}]:
        print(clean_mon(t))

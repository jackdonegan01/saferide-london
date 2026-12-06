#!/usr/bin/env python3
"""Build data/places.json from OpenStreetMap: the places in London you can
search for on the phone. That's neighbourhoods, stations, airports, parks,
attractions, schools, hospitals, cafés, pubs, shops, offices, named
buildings and estates, every named street, river and canal (one entry per
stretch, not per piece of road).

Each place has a name, a point, the kind of place (for its icon), how
notable it is (for ranking), and a line saying where it is ("Praed Street,
Paddington, W2"). Its other names (official, alternative, its branch) are
kept too, for searching: "IKEA" in Wembley is "IKEA Wembley" officially.

Usage:  python3 tools/build_places.py [path/to/greater-london.osm.pbf]
Needs pyosmium:  pip install osmium
"""
import json
import math
import os
from collections import defaultdict
from datetime import date

import osmium

from build_streets import LAT0, LON0, SCALE, KX, KY, london_extract, morton

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "places.json")

# The same kinds the app has icons for.
KINDS = ["area", "train", "bus", "bike", "cafe", "food", "drink", "museum", "park",
         "shop", "school", "health", "road", "home", "pin"]

# Places that name a neighbourhood, for the "where is it" line.
AREA_PLACES = {"town", "suburb", "quarter", "village", "neighbourhood", "hamlet"}
STREETS = {"motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential",
           "living_street", "pedestrian", "service", "road", "cycleway", "footway", "path",
           "bridleway", "track", "trunk_link", "primary_link", "secondary_link", "tertiary_link"}
MAIN_ROADS = {"trunk", "primary", "secondary"}
WATERWAYS = {"river", "canal", "stream"}
BIG_WATERWAYS = {"river", "canal"}
# Other names a place goes by, for searching. Not old names: a shop's
# old_name is often the shop that was there before.
ALIASES = ("official_name", "alt_name", "short_name", "loc_name", "branch")
# Named things that aren't places anyone heads for.
SKIP_AMENITY = {"parking", "parking_space", "parking_entrance", "bicycle_parking", "motorcycle_parking",
                "charging_station", "parcel_locker", "vending_machine", "waste_basket", "waste_disposal",
                "bench", "telephone", "post_box", "atm", "drinking_water", "shelter", "grit_bin", "clock",
                "letter_box", "car_sharing", "taxi", "loading_dock", "compressed_air", "recycling",
                "bicycle_wash", "water_point", "lounger", "hunting_stand", "toilets"}
SKIP_LEISURE = {"picnic_table", "outdoor_seating", "fitness_station", "slipway", "firepit", "bleachers",
                "swimming_area", "track"}
SMALL_BUILDINGS = {"house", "detached", "semidetached_house", "terrace", "bungalow", "garage", "garages",
                   "shed", "hut", "cabin", "roof", "carport", "greenhouse", "static_caravan", "construction"}


def classify(t):
    """(kind, how notable 0-5) for a named feature worth finding, or None.
    The last few, found only by their building or land use, are "weak": they
    give way to anything else of the same name nearby (a museum's building)."""
    place, rail, am, shop = t.get("place"), t.get("railway"), t.get("amenity"), t.get("shop")
    tour, leis, hist = t.get("tourism"), t.get("leisure"), t.get("historic")
    if place in ("town", "suburb", "borough", "quarter", "village"):
        return "area", 5
    if place in ("neighbourhood", "hamlet", "square", "island"):
        return "area", 4
    if place == "locality":
        return "area", 2
    if t.get("aeroway") == "aerodrome":
        return "pin", 5
    if t.get("aeroway") == "terminal":
        return "pin", 3
    rails = any(t.get(k) == "yes" for k in ("train", "subway", "light_rail", "tram"))
    if rail in ("station", "halt") or (t.get("public_transport") == "station" and rails):
        return "train", 5
    if rail == "tram_stop":
        return "train", 3
    if am == "bus_station" or (t.get("public_transport") == "station" and t.get("bus") == "yes"):
        return "bus", 3
    if am in ("bicycle_rental", "bicycle_repair_station") or shop == "bicycle":
        return "bike", 2
    if am == "cafe":
        return "cafe", 1
    if am in ("restaurant", "fast_food", "food_court", "ice_cream"):
        return "food", 1
    if am in ("pub", "bar", "biergarten", "nightclub"):
        return "drink", 1
    if (leis in ("park", "garden", "nature_reserve", "common", "recreation_ground", "golf_course")
            or t.get("landuse") in ("recreation_ground", "village_green", "cemetery", "allotments", "forest")
            or t.get("natural") in ("wood", "heath", "grassland", "water")):
        return "park", 2  # bigger ones are bumped up by their size
    if (tour in ("museum", "gallery", "attraction", "zoo", "theme_park", "viewpoint", "aquarium")
            or am in ("theatre", "cinema", "arts_centre", "events_venue", "conference_centre")
            or hist in ("monument", "castle", "ship", "palace", "fort")):
        return "museum", 4
    if am == "university":
        return "school", 3
    if am in ("school", "college", "library", "kindergarten"):
        return "school", 2
    if am == "hospital":
        return "health", 3
    if am in ("clinic", "doctors", "pharmacy", "dentist"):
        return "health", 1
    if leis in ("sports_centre", "stadium", "fitness_centre", "ice_rink", "marina", "sports_hall", "swimming_pool"):
        return "pin", 2
    if shop in ("mall", "department_store") or t.get("landuse") == "retail":
        return "shop", 2
    if shop or am == "marketplace":
        return "shop", 1
    if tour in ("hotel", "hostel", "guest_house"):
        return "home", 1
    if hist == "building" or am in ("place_of_worship", "community_centre", "townhall", "police", "fire_station",
                                    "post_office", "courthouse", "social_centre", "music_school"):
        return "pin", 1
    if t.get("office") == "diplomatic":
        return "pin", 2
    if t.get("office") or t.get("club") or (am and am not in SKIP_AMENITY):
        return "pin", 1
    if t.get("healthcare"):
        return "health", 1
    if t.get("craft"):
        return "shop", 1
    if hist == "memorial" or tour in ("artwork", "picnic_site", "camp_site"):
        return "museum", 1
    if leis and leis not in SKIP_LEISURE:
        return ("park" if leis in ("playground", "pitch", "dog_park") else "pin"), 1
    if t.get("landuse") == "residential":
        return "area", 1, "weak"  # an estate
    if t.get("landuse") in ("commercial", "industrial"):
        return "pin", 1, "weak"  # a business park, an industrial estate
    if t.get("building") and t["building"] not in SMALL_BUILDINGS:
        return "pin", 0, "weak"
    return None  # houses, bus stops, car parks and the like aren't searched for


def names(t):
    """The name to show, and the place's other names to search by. A shop's
    name with its official name or branch shows which one it is ("IKEA
    Wembley")."""
    name = t["name"].strip()
    official, branch = t.get("official_name", "").strip(), t.get("branch", "").strip()
    shown = name
    if official.lower().startswith(name.lower() + " ") and len(official) <= 40:
        shown = official
    elif branch and branch.lower() not in name.lower():
        shown = f"{name} {branch}"
    also = []
    for k in ALIASES:
        for v in t.get(k, "").split(";"):
            v = v.strip()
            if v and v.lower() not in shown.lower() and v not in also:
                also.append(v)
    return shown, ";".join(also)


def where(t):
    """The start of a place's "where is it" line from its address, e.g. "Praed Street"."""
    return t.get("addr:street", "")


def outward(t):
    """The first half of its postcode ("W2"), if it has one."""
    pc = t.get("addr:postcode", "").strip().upper()
    return pc.split()[0] if " " in pc else ""


def read(path):
    places, street_ways, water_ways, areas = [], [], [], []
    fp = osmium.FileProcessor(path).with_areas().with_filter(osmium.filter.KeyFilter("name"))
    for o in fp:
        t = {tag.k: tag.v for tag in o.tags}
        name = t["name"].strip()
        if o.is_relation():
            continue
        if o.is_way():
            lines = (street_ways, t["highway"]) if t.get("highway") in STREETS else \
                (water_ways, t["waterway"]) if t.get("waterway") in WATERWAYS else None
            if lines:
                pts = [(n.location.lon, n.location.lat) for n in o.nodes if n.location.valid()]
                if pts:
                    lines[0].append((name, lines[1], pts))
            continue
        if name.isdigit():
            continue  # a house number in the name field
        c = classify(t)
        if o.is_node():
            pt, size = (o.location.lon, o.location.lat), 0
        else:  # an area: from a closed way or a multipolygon relation
            if t.get("highway"):
                continue  # squares and roundabouts come through as streets
            rings = [[(n.lon, n.lat) for n in ring] for ring in o.outer_rings()]
            if not rings or not rings[0]:
                continue
            pt, size = centroid(rings)
        if t.get("place") in AREA_PLACES:
            areas.append((name, pt, t["place"] in ("town", "suburb", "quarter", "village")))
        if c:
            kind, rank, *weak = c
            if kind == "park" and size > 200000:
                rank = 4
            elif kind == "park" and size > 20000:
                rank = 3
            shown, also = names(t)
            places.append({"name": shown, "also": also, "pt": pt, "kind": kind, "rank": rank, "weak": bool(weak),
                           "street": where(t), "pc": outward(t)})
    return places, street_ways, water_ways, areas


def centroid(rings):
    """A polygon's middle (lon, lat) and its size in square metres, from its outer rings."""
    sx = sy = total = 0.0
    for ring in rings:
        xy = [((lon - LON0) * KX, (lat - LAT0) * KY) for lon, lat in ring]
        a = cx = cy = 0.0
        for (x0, y0), (x1, y1) in zip(xy, xy[1:] + xy[:1]):
            cross = x0 * y1 - x1 * y0
            a += cross
            cx += (x0 + x1) * cross
            cy += (y0 + y1) * cross
        if abs(a) < 1e-6:
            continue
        sx += cx / 3
        sy += cy / 3
        total += a / 2
    if abs(total) < 1e-6:
        lon = sum(p[0] for p in rings[0]) / len(rings[0])
        lat = sum(p[1] for p in rings[0]) / len(rings[0])
        return (lon, lat), 0
    x, y = sx / (2 * total), sy / (2 * total)
    return (x / KX + LON0, y / KY + LAT0), abs(total)


def metres(p, q):
    return math.hypot((p[0] - q[0]) * KX, (p[1] - q[1]) * KY)


def stretches(ways, kind, big):
    """One entry per stretch of a named street (or river): pieces with the
    same name that meet, or come within ~200 m of each other, are one. Long
    ones, and main roads (or rivers and canals: `big`), rank higher."""
    CELL = 200
    parent = list(range(len(ways)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    seen = {}
    for i, (name, _, pts) in enumerate(ways):
        for lon, lat in pts:
            key = (name, int((lon - LON0) * KX // CELL), int((lat - LAT0) * KY // CELL))
            if key in seen:
                parent[find(i)] = find(seen[key])
            else:
                seen[key] = i
    groups = defaultdict(list)
    for i in range(len(ways)):
        groups[find(i)].append(i)

    out = []
    for members in groups.values():
        name = ways[members[0]][0]
        pts = [p for i in members for p in ways[i][2]]
        length = sum(metres(a, b) for i in members for a, b in zip(ways[i][2], ways[i][2][1:]))
        mid = (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
        pt = min(pts, key=lambda p: metres(p, mid))  # a point actually on the street
        main = any(ways[i][1] in big for i in members)
        rank = (3 if length > 1500 else 2 if length > 400 else 1) + (1 if main else 0)
        out.append({"name": name, "also": "", "pt": pt, "kind": kind, "rank": rank, "weak": False,
                    "street": "", "pc": ""})
    return out


def label_areas(places, areas):
    """Add the nearest neighbourhood to each place's "where is it" line."""
    CELL = 1000
    grid = defaultdict(list)
    for name, pt, big in areas:
        grid[(int((pt[0] - LON0) * KX // CELL), int((pt[1] - LAT0) * KY // CELL))].append((name, pt, big))
    for p in places:
        cx, cy = int((p["pt"][0] - LON0) * KX // CELL), int((p["pt"][1] - LAT0) * KY // CELL)
        best, bd = "", 2500
        for i in range(-2, 3):
            for j in range(-2, 3):
                for name, pt, big in grid.get((cx + i, cy + j), ()):
                    d = metres(p["pt"], pt)
                    if d < bd and name != p["name"] and (big or p["kind"] != "area"):
                        best, bd = name, d
        p["area"] = best


def dedupe(places):
    """A station is often mapped three times (a point, its outline, a
    transport stop); keep the most notable of same-named places of a kind
    within ~200 m of each other. A weak one (a building, say) goes if
    anything nearby has its name: a museum's building is the museum."""
    keep, named = {}, set()
    for p in sorted(places, key=lambda p: (p["weak"], -p["rank"])):
        x, y = (p["pt"][0] - LON0) * KX, (p["pt"][1] - LAT0) * KY
        name, cx, cy = p["name"].lower(), int(x // 200), int(y // 200)
        near = [(cx + i, cy + j) for i in (-1, 0, 1) for j in (-1, 0, 1)]
        if any((name, p["kind"], c) in keep for c in near) or (p["weak"] and any((name, c) in named for c in near)):
            continue
        keep[(name, p["kind"], (cx, cy))] = p
        named.add((name, (cx, cy)))
    return list(keep.values())


def build(path):
    places, street_ways, water_ways, areas = read(path)
    places = dedupe(places + stretches(street_ways, "road", MAIN_ROADS) + stretches(water_ways, "pin", BIG_WATERWAYS))
    label_areas(places, areas)

    # Stored a column at a time, nearby places next to each other (so their
    # coordinates are small steps), with the streets, neighbourhoods and
    # postcode districts of the "where is it" lines in a shared word list. The
    # few places with other names have them in `also`: [index, "name;name", …].
    q = lambda p: (round((p["pt"][0] - LON0) * SCALE), round((p["pt"][1] - LAT0) * SCALE))
    places.sort(key=lambda p: morton(q(p)[0] + 2 ** 21, q(p)[1] + 2 ** 21))
    words, word_ix = [""], {"": 0}

    def word(w):
        if w not in word_ix:
            word_ix[w] = len(words)
            words.append(w)
        return word_ix[w]

    names, also, xy, kinds, where_, px, py = [], [], [], [], [], 0, 0
    for p in places:
        x, y = q(p)
        if p["also"]:
            also += [len(names), p["also"]]
        names.append(p["name"])
        xy += [x - px, y - py]
        px, py = x, y
        kinds.append(KINDS.index(p["kind"]) * 8 + p["rank"])
        parts = []
        for w in (p["street"], p["area"], p["pc"]):
            if w and w != p["name"] and w not in parts:
                parts.append(w)
        where_.append([word(w) for w in parts] if len(parts) > 1 else word(parts[0]) if parts else 0)
    return {"built": date.today().isoformat(), "origin": [LON0, LAT0], "scale": SCALE, "kinds": KINDS,
            "names": names, "also": also, "xy": xy, "kind": kinds, "where": where_, "words": words}


def main():
    data = build(london_extract())
    with open(OUT, "w") as f:
        json.dump(data, f, separators=(",", ":"), ensure_ascii=False)
    print(f"{len(data['names'])} places, {os.path.getsize(OUT) / 1e6:.1f} MB -> {OUT}")


if __name__ == "__main__":
    main()

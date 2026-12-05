"""Real-street marathon routes on OpenStreetMap (used when ROUTE_ENGINE=osm).

NOT IN THE CODELAB
------------------
`tools.py` draws the route on a synthetic street grid. This module draws it on
the real street network instead, with free public services and no API keys:

1. Landmarks: verified coordinates from `landmarks.json`; any other name is
   looked up in OpenStreetMap with Nominatim.
2. Streets: OSRM routes the loop start -> landmarks -> start on OpenStreetMap
   (the "car" network by default: the wide avenues a marathon closes).
3. Exact distance: if the loop is short, extra turn points on a ring around the
   course make it longer; the last metres are an out-and-back from the start.
   If it is longer than a marathon, the landmark farthest from the start is
   dropped (and reported).
4. Elevation: Open-Meteo (Copernicus 90 m DEM) every 250 m, for the profile.

Only standard library: the module is loaded by file path, like tools.py.
Every network call goes through `_get_json`, which the tests replace.

Services (all free, fair use, please keep traffic low):
- OSRM by FOSSGIS: https://routing.openstreetmap.de  (override with OSRM_URL)
- Nominatim: https://nominatim.openstreetmap.org   (max 1 request per second)
- Open-Meteo elevation: https://open-meteo.com/en/docs/elevation-api
Route data © OpenStreetMap contributors, ODbL.
"""

from __future__ import annotations

import json
import math
import os
import pathlib
import re
import time
import unicodedata
import urllib.parse
import urllib.request
from typing import Any

MARATHON_KM = 42.195
USER_AGENT = "adk-a2a-marathon-agents/0.1 (marathon planner workshop)"
ATTRIBUTION = (
    "Streets © OpenStreetMap contributors (ODbL) · routing OSRM (FOSSGIS) · "
    "elevation Open-Meteo (Copernicus DEM GLO-90)"
)

OSRM_PROFILES = {
    "car": "https://routing.openstreetmap.de/routed-car/route/v1/driving",
    "foot": "https://routing.openstreetmap.de/routed-foot/route/v1/foot",
    "bike": "https://routing.openstreetmap.de/routed-bike/route/v1/bike",
}
NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
ELEVATION_URL = "https://api.open-meteo.com/v1/elevation"

GAZETTEER_PATH = pathlib.Path(__file__).with_name("landmarks.json")

SIMPLIFY_TOLERANCE_M = 3.0   # Douglas-Peucker: drops points that add < 3 m of shape
NEAR_START_KM = 0.15         # a landmark this close to the start is "at the start"
TARGET_LOOP_GAP_KM = (0.4, 4.0)  # loop is this much shorter than 42.195 -> spur 0.2-2 km each way
MAX_RING_RADIUS_KM = 5.0  # last resort; city landmarks are tried first
ELEVATION_STEP_KM = 0.25  # ~170 points per marathon (Open-Meteo counts each point)


class RouteError(RuntimeError):
    """The real-street route could not be built (the caller falls back)."""


# ---------------------------------------------------------------------------
# Network
# ---------------------------------------------------------------------------

def _get_json(url: str, timeout: float = 30.0) -> Any:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


_last_nominatim_call = 0.0
_geocode_cache: dict[str, tuple[float, float, str] | None] = {}


def _nominatim(query: str, viewbox: tuple[float, float, float, float] | None) -> tuple[float, float, str] | None:
    """(lat, lng, display_name) of the best match, or None. Respects 1 request/s."""
    global _last_nominatim_call
    key = f"{query}|{viewbox}"
    if key in _geocode_cache:
        return _geocode_cache[key]
    params = {"q": query, "format": "jsonv2", "limit": 1}
    if viewbox:
        params.update(viewbox=",".join(f"{v:.5f}" for v in viewbox), bounded=1)
    wait = 1.1 - (time.monotonic() - _last_nominatim_call)
    if wait > 0:
        time.sleep(wait)
    _last_nominatim_call = time.monotonic()
    results = _get_json(f"{NOMINATIM_URL}?{urllib.parse.urlencode(params)}")
    found = (float(results[0]["lat"]), float(results[0]["lon"]), results[0].get("display_name", query)) if results else None
    _geocode_cache[key] = found
    return found


def osrm_route(points: list[tuple[float, float]], profile: str = "car") -> list[tuple[float, float]]:
    """Street path through `points` (lat, lng), as a list of (lat, lng)."""
    base = os.environ.get("OSRM_URL") or OSRM_PROFILES.get(profile)
    if not base:
        raise RouteError(f"Unknown ROUTE_PROFILE '{profile}'. Use one of: {', '.join(OSRM_PROFILES)}")
    coords = ";".join(f"{lng:.6f},{lat:.6f}" for lat, lng in points)
    data = _get_json(f"{base.rstrip('/')}/{coords}?overview=full&geometries=geojson&steps=false")
    if data.get("code") != "Ok" or not data.get("routes"):
        raise RouteError(f"OSRM could not route: {data.get('code')} {data.get('message', '')}".strip())
    return _dedupe([(lat, lng) for lng, lat in data["routes"][0]["geometry"]["coordinates"]])


def fetch_elevations(points: list[tuple[float, float]], batch: int = 100) -> list[float]:
    """Elevation in metres above sea level for each (lat, lng) point."""
    out: list[float] = []
    for i in range(0, len(points), batch):
        chunk = points[i:i + batch]
        params = urllib.parse.urlencode({
            "latitude": ",".join(f"{p[0]:.5f}" for p in chunk),
            "longitude": ",".join(f"{p[1]:.5f}" for p in chunk),
        })
        data = _get_json(f"{ELEVATION_URL}?{params}")
        values = data.get("elevation") or []
        if len(values) != len(chunk):
            raise RouteError("Elevation service returned an unexpected number of values")
        out.extend(float(v) for v in values)
    return out


# ---------------------------------------------------------------------------
# Geometry (points are (lat, lng); distances in km unless the name says _m)
# ---------------------------------------------------------------------------

def haversine_km(a: tuple[float, float], b: tuple[float, float]) -> float:
    lat1, lon1, lat2, lon2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * 6371.0088 * math.asin(math.sqrt(h))


def line_length_km(line: list[tuple[float, float]]) -> float:
    return sum(haversine_km(a, b) for a, b in zip(line, line[1:]))


def offset(center: tuple[float, float], dx_km: float, dy_km: float) -> tuple[float, float]:
    lat, lng = center
    return (lat + dy_km / 110.574, lng + dx_km / (111.320 * math.cos(math.radians(lat))))


def _dedupe(line: list[tuple[float, float]]) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for p in line:
        if not out or haversine_km(out[-1], p) > 1e-6:
            out.append(p)
    return out


def simplify(line: list[tuple[float, float]], tolerance_m: float = SIMPLIFY_TOLERANCE_M) -> list[tuple[float, float]]:
    """Douglas-Peucker on a local metric projection (iterative, no recursion limit)."""
    line = _dedupe(line)
    n = len(line)
    if n < 3:
        return line
    kx = 111_320.0 * math.cos(math.radians(line[0][0]))
    ky = 110_574.0
    pts = [(p[1] * kx, p[0] * ky) for p in line]
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        ax, ay = pts[a]
        dx, dy = pts[b][0] - ax, pts[b][1] - ay
        seg2 = dx * dx + dy * dy
        best, idx = -1.0, -1
        for i in range(a + 1, b):
            px, py = pts[i][0] - ax, pts[i][1] - ay
            t = 0.0 if seg2 == 0 else max(0.0, min(1.0, (px * dx + py * dy) / seg2))
            d = math.hypot(px - t * dx, py - t * dy)
            if d > best:
                best, idx = d, i
        if best > tolerance_m:
            keep[idx] = True
            stack.extend(((a, idx), (idx, b)))
    return [p for p, k in zip(line, keep) if k]


def cut_line(line: list[tuple[float, float]], km: float) -> list[tuple[float, float]]:
    """The first `km` of a polyline (the last point is interpolated)."""
    out, acc = [line[0]], 0.0
    for a, b in zip(line, line[1:]):
        seg = haversine_km(a, b)
        if acc + seg >= km:
            t = (km - acc) / seg if seg else 0.0
            out.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
            return out
        out.append(b)
        acc += seg
    raise RouteError(f"Line is {acc:.2f} km long, shorter than the {km:.2f} km requested")


def points_every(line: list[tuple[float, float]], step_km: float) -> list[tuple[float, tuple[float, float]]]:
    """(km, point) at km 0, step, 2*step, ... and at the end of the line."""
    out = [(0.0, line[0])]
    acc, target = 0.0, step_km
    for a, b in zip(line, line[1:]):
        seg = haversine_km(a, b)
        while seg > 0 and acc + seg >= target:
            t = (target - acc) / seg
            out.append((target, (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)))
            target += step_km
        acc += seg
    if acc - out[-1][0] > 1e-6:
        out.append((acc, line[-1]))
    return out


def locate(line: list[tuple[float, float]], point: tuple[float, float], start_index: int = 0) -> tuple[float, float, int]:
    """Closest approach of the line to `point`, searching from `start_index`.

    Returns (km along the line, distance to the point in metres, segment index).
    """
    lat0 = math.radians(point[0])
    kx, ky = 111.320 * math.cos(lat0), 110.574
    px, py = point[1] * kx, point[0] * ky
    km_before = line_length_km(line[:start_index + 1])
    best = (math.inf, 0.0, start_index)  # (distance km, km along, segment index)
    acc = km_before
    for i in range(start_index, len(line) - 1):
        a, b = line[i], line[i + 1]
        ax, ay, bx, by = a[1] * kx, a[0] * ky, b[1] * kx, b[0] * ky
        dx, dy = bx - ax, by - ay
        seg2 = dx * dx + dy * dy
        t = 0.0 if seg2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / seg2))
        d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
        seg_km = haversine_km(a, b)
        if d < best[0]:
            best = (d, acc + t * seg_km, i)
        acc += seg_km
    return best[1], best[0] * 1000.0, best[2]


# ---------------------------------------------------------------------------
# Landmarks
# ---------------------------------------------------------------------------

def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def load_gazetteer(city_key: str | None) -> dict[str, Any]:
    if not city_key or not GAZETTEER_PATH.exists():
        return {}
    data = json.loads(GAZETTEER_PATH.read_text(encoding="utf-8"))
    return data.get("cities", {}).get(city_key, {})


def gazetteer_lookup(name: str, gazetteer: dict[str, Any]) -> dict[str, Any] | None:
    """Best entry whose alias matches the name (longest alias wins)."""
    query = f" {normalize(name)} "
    best, best_len = None, 0
    for entry in gazetteer.get("landmarks", []):
        for alias in [entry["name"], *entry.get("aliases", [])]:
            alias_n = normalize(alias)
            if len(alias_n) < 5:
                continue
            if f" {alias_n} " in query or (len(query.strip()) >= 8 and query.strip() in alias_n):
                if len(alias_n) > best_len:
                    best, best_len = entry, len(alias_n)
    return best


def resolve_landmark(name: str, gazetteer: dict[str, Any], city: str,
                     center: tuple[float, float]) -> dict[str, Any] | None:
    entry = gazetteer_lookup(name, gazetteer)
    if entry:
        return {"name": entry["name"], "query": name, "lat": entry["lat"], "lng": entry["lng"],
                "source": entry.get("source", "landmarks.json"), "address": entry.get("address"),
                "maps_url": entry.get("maps_url")}
    lat, lng = center
    viewbox = (lng - 0.15, lat + 0.15, lng + 0.15, lat - 0.15)  # ~16 km around the center
    found = _nominatim(f"{name}, {city}", viewbox) or _nominatim(name, viewbox)
    if not found:
        return None
    return {"name": name, "query": name, "lat": found[0], "lng": found[1],
            "source": "OpenStreetMap (Nominatim)", "address": found[2],
            "maps_url": f"https://www.openstreetmap.org/?mlat={found[0]:.6f}&mlon={found[1]:.6f}#map=17/{found[0]:.6f}/{found[1]:.6f}"}


def geocode_city(city: str) -> tuple[float, float] | None:
    found = _nominatim(city, None)
    return (found[0], found[1]) if found else None


# ---------------------------------------------------------------------------
# Course design
# ---------------------------------------------------------------------------

def _bearing(origin: tuple[float, float], p: tuple[float, float]) -> float:
    """Angle of p seen from origin, in radians (east = 0, north = pi/2)."""
    kx = math.cos(math.radians(origin[0]))
    return math.atan2(p[0] - origin[0], (p[1] - origin[1]) * kx)


def _order_loop(start: tuple[float, float], stops: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Visit the stops counter-clockwise around their centroid, starting next to the start."""
    if len(stops) < 2:
        return list(stops)
    pts = [start, *[(s["lat"], s["lng"]) for s in stops]]
    centroid = (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
    a0 = _bearing(centroid, start)
    return sorted(stops, key=lambda s: (_bearing(centroid, (s["lat"], s["lng"])) - a0) % (2 * math.pi))


def _ring_points(center: tuple[float, float], radius_km: float, avoid: list[float]) -> list[dict[str, Any]]:
    """Four turn points on a ring, skipping directions that already have a landmark."""
    out = []
    for k in range(4):
        ang = math.pi / 4 + k * math.pi / 2
        if any(abs((ang - a + math.pi) % (2 * math.pi) - math.pi) < math.pi / 4 for a in avoid):
            continue
        lat, lng = offset(center, radius_km * math.cos(ang), radius_km * math.sin(ang))
        out.append({"name": f"Turn point {k + 1}", "lat": lat, "lng": lng, "turn_point": True})
    return out


def build_real_route(
    city: str,
    city_key: str | None,
    center: tuple[float, float] | None,
    landmarks: list[str],
    start: tuple[float, float] | None = None,
    profile: str | None = None,
) -> dict[str, Any]:
    """Design an exact 42.195 km course on real streets. Raises RouteError."""
    profile = (profile or os.environ.get("ROUTE_PROFILE") or "car").strip().lower()
    notes: list[str] = []
    location_source = "known_city" if city_key else "geocoded"
    if center is None:
        center = geocode_city(city)
        if center is None:
            raise RouteError(f"Could not find '{city}' in OpenStreetMap")
    gazetteer = load_gazetteer(city_key)

    # Start / finish
    start_name = "Start / Finish line"
    if start is not None:
        location_source = "coordinates"
    elif gazetteer.get("start_finish"):
        entry = gazetteer_lookup(gazetteer["start_finish"], gazetteer)
        if entry:
            start, start_name = (entry["lat"], entry["lng"]), entry["name"]
    if start is None:
        start = center

    # Landmarks: resolve, skip duplicates and the ones at the start
    resolved: list[dict[str, Any]] = []
    unresolved: list[str] = []
    at_start: list[dict[str, Any]] = []
    for name in landmarks:
        lm = resolve_landmark(name, gazetteer, city, center)
        if lm is None:
            unresolved.append(name)
        elif any(r["name"] == lm["name"] for r in [*resolved, *at_start]):
            continue
        elif haversine_km(start, (lm["lat"], lm["lng"])) <= NEAR_START_KM:
            at_start.append(lm)
        else:
            resolved.append(lm)

    def loop_through(stops: list[dict[str, Any]]) -> list[tuple[float, float]]:
        ordered = _order_loop(start, stops)
        if not ordered:
            return [start]
        return simplify(osrm_route([start, *[(s["lat"], s["lng"]) for s in ordered], start], profile))

    # Too long? Drop the landmark farthest from the start until it fits.
    dropped: list[str] = []
    stops = list(resolved)
    loop = loop_through(stops)
    while line_length_km(loop) > MARATHON_KM - TARGET_LOOP_GAP_KM[0] and stops:
        far = max(stops, key=lambda s: haversine_km(start, (s["lat"], s["lng"])))
        stops.remove(far)
        dropped.append(far["name"])
        loop = loop_through(stops)

    # Too short? First pass more of the city's known landmarks (closest to the
    # start first), so the course stays in the city instead of its outskirts.
    used = {s["name"] for s in [*stops, *at_start]} | {start_name}
    fillers = sorted(
        (e for e in gazetteer.get("landmarks", []) if e["name"] not in used and not e["name"].lower().startswith("hospital")),
        key=lambda e: haversine_km(start, (e["lat"], e["lng"])),
    )
    for entry in fillers:
        if line_length_km(loop) >= MARATHON_KM - TARGET_LOOP_GAP_KM[1]:
            break
        if haversine_km(start, (entry["lat"], entry["lng"])) <= NEAR_START_KM:
            continue
        extra = {"name": entry["name"], "query": entry["name"], "lat": entry["lat"], "lng": entry["lng"],
                 "source": entry.get("source", "landmarks.json"), "address": entry.get("address"),
                 "maps_url": entry.get("maps_url"), "added": True}
        candidate = loop_through([*stops, extra])
        if line_length_km(candidate) <= MARATHON_KM - TARGET_LOOP_GAP_KM[0]:
            stops.append(extra)
            loop = candidate
            notes.append(f"Added {entry['name']} to lengthen the course.")

    # Still too short? Add turn points on a ring and search the radius (bisection).
    if line_length_km(loop) < MARATHON_KM - TARGET_LOOP_GAP_KM[1]:
        pts = [start, *[(s["lat"], s["lng"]) for s in stops]]
        ring_center = (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
        avoid = [_bearing(ring_center, (s["lat"], s["lng"])) for s in stops
                 if haversine_km(ring_center, (s["lat"], s["lng"])) > 1.0]
        lo, hi = 0.5, MAX_RING_RADIUS_KM
        best_loop, best_gap = loop, MARATHON_KM - line_length_km(loop)
        for _ in range(8):
            radius = (lo + hi) / 2
            candidate = loop_through([*stops, *_ring_points(ring_center, radius, avoid)])
            gap = MARATHON_KM - line_length_km(candidate)
            if 0 < gap < best_gap or (best_gap <= 0 < gap):
                best_loop, best_gap = candidate, gap
            if gap > TARGET_LOOP_GAP_KM[1]:
                lo = radius
            elif gap < TARGET_LOOP_GAP_KM[0]:
                hi = radius
            else:
                break
        loop = best_loop
    loop_km = line_length_km(loop)
    if loop_km > MARATHON_KM:
        raise RouteError(f"The loop through the landmarks is {loop_km:.1f} km, longer than a marathon")

    # Out-and-back from the start for the exact distance, pointing away from the loop.
    spur_km = (MARATHON_KM - loop_km) / 2
    line = loop
    if spur_km > 0.001:
        cx = sum(p[0] for p in loop) / len(loop)
        cy = sum(p[1] for p in loop) / len(loop)
        base = _bearing((cx, cy), start) if len(loop) > 2 else 0.0
        spur = None
        for turn in (0, math.pi / 4, -math.pi / 4, math.pi / 2, -math.pi / 2, math.pi):
            for reach in (1.5, 2.5, 4.0):
                d = spur_km * reach + 0.5
                target = offset(start, d * math.cos(base + turn), d * math.sin(base + turn))
                path = simplify(osrm_route([start, target], profile))
                if line_length_km(path) >= spur_km:
                    spur = cut_line(path, spur_km)
                    break
            if spur:
                break
        if spur is None:
            raise RouteError("Could not find a street long enough for the out-and-back section")
        line = [*spur, *reversed(spur[:-1]), *loop[1:]]
        notes.append(f"Out-and-back of {spur_km:.2f} km each way right after the start "
                     f"(turnaround at km {spur_km:.2f}).")
    loop_start_km = 2 * spur_km if spur_km > 0.001 else 0.0

    # Where each landmark is passed (km mark and distance from the street).
    loop_start_index = len(line) - len(loop)
    visited: list[dict[str, Any]] = []
    search_from = loop_start_index
    for lm in _order_loop(start, stops):
        km, off_m, idx = locate(line, (lm["lat"], lm["lng"]), search_from)
        search_from = idx
        visited.append({**lm, "km": round(km, 2), "offset_m": round(off_m)})
    for lm in at_start:
        visited.insert(0, {**lm, "km": 0.0, "offset_m": round(haversine_km(start, (lm["lat"], lm["lng"])) * 1000)})

    # Elevation profile
    elevation_profile = None
    elevation = None
    samples = points_every(line, ELEVATION_STEP_KM)
    try:
        heights = fetch_elevations([p for _, p in samples])
        elevation_profile = [[round(km, 2), round(h, 1)] for (km, _), h in zip(samples, heights)]
        window = [heights[max(0, i - 1):i + 2] for i in range(len(heights))]
        smooth = [sum(w) / len(w) for w in window]
        diffs = [b - a for a, b in zip(smooth, smooth[1:])]
        elevation = {
            "gain_m": round(sum(d for d in diffs if d > 0)),
            "loss_m": round(-sum(d for d in diffs if d < 0)),
            "min_m": round(min(heights)),
            "max_m": round(max(heights)),
            "start_m": round(heights[0]),
        }
    except Exception as exc:  # the route is still valid without the profile
        notes.append(f"Elevation profile unavailable ({exc}).")

    if unresolved:
        notes.append("Not found in OpenStreetMap, left out: " + ", ".join(unresolved) + ".")
    if dropped:
        notes.append("Left out to keep 42.195 km (too far from the start): " + ", ".join(dropped) + ".")

    return {
        "line": line,
        "start": start,
        "start_name": start_name,
        "location_source": location_source,
        "profile": profile,
        "landmarks": visited,
        "unresolved": unresolved,
        "dropped": dropped,
        "out_and_back_km": round(spur_km, 3) if spur_km > 0.001 else 0.0,
        "loop_start_km": round(loop_start_km, 3),
        "elevation_profile": elevation_profile,
        "elevation": elevation,
        "notes": notes,
        "attribution": ATTRIBUTION,
    }

"""Try the route tool for one city, without calling any model.

Usage:
    uv run python scripts/try_route.py "San Salvador"
    uv run python scripts/try_route.py "Tegucigalpa, Honduras" --theme fast

    # Real streets (OpenStreetMap), straight into the 3D viewer:
    uv run python scripts/try_route.py "San Salvador" --engine osm         --landmark "Catedral Metropolitana" --landmark "Monumento al Divino Salvador del Mundo"         --landmark "Estadio Cuscatlán" --water 2.5 --out viewer/data/route.geojson

Prints how the city was resolved and the route numbers, and saves the
route as route.geojson (you can open it at https://geojson.io).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
TOOLS = ROOT / "src/planner_agent/skills/route-planning/tools.py"


def load_route_tools():
    spec = importlib.util.spec_from_file_location("route_planning_tools", TOOLS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main() -> int:
    parser = argparse.ArgumentParser(description="Try plan_marathon_route for one city")
    parser.add_argument("city", help='City name, e.g. "San Salvador"')
    parser.add_argument("--theme", default="scenic", choices=["scenic", "fast"])
    parser.add_argument("--out", default="route.geojson", help="Where to save the GeoJSON")
    parser.add_argument("--engine", choices=["synthetic", "osm"], default=os.environ.get("ROUTE_ENGINE", "synthetic"),
                        help="synthetic = made-up grid (offline); osm = real streets (needs internet)")
    parser.add_argument("--landmark", action="append", default=[], help="Landmark to pass (repeat the flag)")
    parser.add_argument("--water", type=float, default=5.0, help="Km between water stations (2.5 for hot cities)")
    args = parser.parse_args()

    os.environ["ROUTE_ENGINE"] = args.engine
    tools = load_route_tools()
    matched, center = tools.resolve_city(args.city)
    route = tools.plan_marathon_route(args.city, args.landmark, theme=args.theme, water_interval_km=args.water)

    if matched:
        print(f"✔ '{args.city}' → known city '{matched}' at {center}")
    else:
        print(f"! '{args.city}' is not in CITY_CENTERS: the route uses a placeholder center.")
        print("  Add it to CITY_CENTERS in src/planner_agent/skills/route-planning/tools.py")
    print(f"  Engine: {route['route_engine']}")
    print(f"  Distance: {route['distance_km']} km ({route['distance_miles']} mi)")
    print(f"  Water stations: {route['water_stations']} · Medical tents: {route['medical_tents']}")
    for lm in route.get("landmark_km", []):
        print(f"  km {lm['km']:>6}: {lm['name']} ({lm['meters_from_route']} m from the route)")
    if route.get("elevation"):
        e = route["elevation"]
        print(f"  Elevation: +{e['gain_m']} m / -{e['loss_m']} m, {e['min_m']}-{e['max_m']} m above sea level")
    if route["summary"].startswith("WARNING"):
        print(f"  {route['summary']}")

    out = pathlib.Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(route["geojson"], indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"  GeoJSON saved to {args.out}")
    return 0 if (matched or route["route_engine"] == "osm") else 1


if __name__ == "__main__":
    sys.exit(main())

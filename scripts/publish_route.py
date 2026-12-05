"""Publish the last generated route so the public viewer (GitHub Pages) shows it.

send_request.py --save-geojson writes viewer/data/route.geojson and
viewer/data/plan.md, which only the local viewer sees (they are gitignored).
This script copies them to viewer/data/published/<city>.geojson / .md, lists
the city in viewer/data/published/index.json and, with --push, commits and
pushes them; the viewer-pages workflow then redeploys the site and the city
appears in the viewer's "Ciudad" selector.

Usage:
    uv run python scripts/publish_route.py "Tegucigalpa" --push
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import re
import shutil
import subprocess
import sys
import unicodedata

ROOT = pathlib.Path(__file__).resolve().parents[1]
VIEWER = ROOT / "viewer"
PUBLISHED = VIEWER / "data" / "published"


def slugify(text: str) -> str:
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-") or "ruta"


def git(*args: str) -> None:
    print("$ git " + " ".join(args))
    subprocess.run(["git", *args], cwd=ROOT, check=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("city", help='Name shown in the viewer, e.g. "Tegucigalpa"')
    parser.add_argument("--route", default=str(VIEWER / "data" / "route.geojson"))
    parser.add_argument("--plan", default=str(VIEWER / "data" / "plan.md"))
    parser.add_argument("--push", action="store_true", help="git commit and push the published files")
    parser.add_argument("--remote", default="mio", help="git remote of your fork (default: mio)")
    parser.add_argument("--branch", default="main", help="branch GitHub Pages deploys from (default: main)")
    args = parser.parse_args()

    route = pathlib.Path(args.route)
    plan = pathlib.Path(args.plan)
    if not route.exists():
        print(f"✗ {route} does not exist: run send_request.py ... --save-geojson viewer/data/route.geojson first.")
        return 1
    json.loads(route.read_text(encoding="utf-8"))  # fail early on a broken file

    slug = slugify(args.city)
    PUBLISHED.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(route, PUBLISHED / f"{slug}.geojson")
    entry = {
        "id": slug,
        "title": args.city,
        "route": f"data/published/{slug}.geojson",
        "plan": f"data/published/{slug}.md" if plan.exists() else None,
        "updated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
    }
    if plan.exists():
        shutil.copyfile(plan, PUBLISHED / f"{slug}.md")

    index_path = PUBLISHED / "index.json"
    index = json.loads(index_path.read_text(encoding="utf-8")) if index_path.exists() else {"cities": []}
    # Same city again replaces the old entry; the newest goes last (the viewer opens it by default).
    index["cities"] = [c for c in index.get("cities", []) if c.get("id") != slug] + [entry]
    index_path.write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"✔ Published {args.city} → viewer/data/published/{slug}.geojson"
          + (f" + {slug}.md" if plan.exists() else " (no plan.md found)"))

    if not args.push:
        print("\nTo put it online, commit and push viewer/data/published (or run again with --push).")
        return 0
    try:
        git("add", "viewer/data/published")
        git("commit", "-m", f"Publish the {args.city} marathon route")
        git("push", args.remote, f"HEAD:{args.branch}")
    except subprocess.CalledProcessError as err:
        print(f"\n✗ git failed ({err}). The files are published locally; fix git and push them.")
        return 1
    print("\n✔ Pushed. In 1–2 minutes GitHub Pages shows it (Actions → viewer-pages).")
    return 0


if __name__ == "__main__":
    sys.exit(main())

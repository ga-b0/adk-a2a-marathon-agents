"""Serve the 3D viewer and let it send requests to the Planner.

Replaces `python -m http.server 8080 --directory viewer`: it serves the same
files and adds a small API, so the viewer's «Pedir un plan» box works like
running send_request.py --save-geojson viewer/data/route.geojson in a shell.

    GET  /api/status            → is a request running? how did the last one end?
    POST /api/plan    {prompt}  → send it to the Planner (A2A) in the background;
                                  saves viewer/data/route.geojson + plan.md
    POST /api/publish {city}    → scripts/publish_route.py <city> --push

Only for the local / Cloud Shell viewer: GitHub Pages is static, so the box
does not show up there. Listens on 127.0.0.1 (Cloud Shell's Web Preview
reaches it), and the API only takes JSON, which a foreign web page cannot send
here without a CORS preflight this server never approves.

Usage:
    uv run python scripts/viewer_server.py                 # http://127.0.0.1:8080
    uv run python scripts/viewer_server.py --port 8081 --planner-url http://127.0.0.1:8084
"""

from __future__ import annotations

import argparse
import functools
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import httpx

ROOT = pathlib.Path(__file__).resolve().parents[1]
VIEWER = ROOT / "viewer"
ROUTE_PATH = VIEWER / "data" / "route.geojson"
MAX_PROMPT = 4000


def _load_send_request():
    spec = importlib.util.spec_from_file_location("send_request", ROOT / "scripts" / "send_request.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


send_request = _load_send_request()


class Jobs:
    """At most one Planner request at a time (it takes minutes and costs tokens)."""

    def __init__(self, planner_url: str):
        self.planner_url = planner_url
        self.lock = threading.Lock()
        self.job: dict = {"state": "idle"}
        self.publish: dict = {"state": "idle"}

    def snapshot(self) -> dict:
        with self.lock:
            job = dict(self.job)
            if job.get("state") == "running":
                job["elapsed_s"] = round(time.time() - job["started"])
            return {"available": True, "planner_url": self.planner_url, "job": job, "publish": dict(self.publish)}

    def start_plan(self, prompt: str) -> bool:
        with self.lock:
            if self.job.get("state") == "running":
                return False
            self.job = {"state": "running", "prompt": prompt, "started": time.time()}
        threading.Thread(target=self._run_plan, args=(prompt,), daemon=True).start()
        return True

    def _finish(self, **fields) -> None:
        with self.lock:
            self.job.update(fields, finished=time.time(), elapsed_s=round(time.time() - self.job["started"]))
        print(f"[viewer_server] plan request {fields.get('state')}: {fields.get('message', '')}")

    def _run_plan(self, prompt: str) -> None:
        print(f"[viewer_server] → Planner: {prompt[:100]}")
        try:
            httpx.get(f"{self.planner_url}/.well-known/agent-card.json", timeout=10).raise_for_status()
        except httpx.HTTPError:
            self._finish(state="error", message=f"No hay Planner en {self.planner_url}. Levántalo en otra pestaña "
                                               "(ROUTE_ENGINE=osm ... src.planner_agent.runtime.local_server).")
            return
        try:
            resp = httpx.post(self.planner_url, json=send_request.build_payload(prompt), timeout=900)
            resp.raise_for_status()
            body = resp.json()
        except Exception as err:  # noqa: BLE001 - report whatever broke to the page
            self._finish(state="error", message=f"Falló la llamada al Planner: {err}")
            return
        if "error" in body:
            self._finish(state="error", message=f"Error JSON-RPC del Planner: {body['error']}")
            return
        result = body.get("result", {})
        task_state = (result.get("status") or {}).get("state", "n/a")
        text = send_request.extract_text(result)
        route = send_request.extract_route(result)
        if not route:
            self._finish(state="error", task_state=task_state,
                         message="La respuesta no trae la ruta (artifact marathon_route). "
                                 + (text[:300] if text else "Revisa la pestaña del Planner."))
            return
        ROUTE_PATH.parent.mkdir(parents=True, exist_ok=True)
        # plan.md first: the viewer redraws when route.geojson changes and then reads the plan.
        if text:
            ROUTE_PATH.with_name("plan.md").write_text(text, encoding="utf-8")
        ROUTE_PATH.write_text(json.dumps(route, ensure_ascii=False), encoding="utf-8")
        self._finish(state="done", task_state=task_state,
                     message=f"Ruta ({len(route.get('features', []))} elementos) y plan guardados.")

    def run_publish(self, city: str) -> None:
        with self.lock:
            if self.publish.get("state") == "running":
                return
            self.publish = {"state": "running", "city": city}
        proc = subprocess.run([sys.executable, str(ROOT / "scripts" / "publish_route.py"), city, "--push"],
                              cwd=ROOT, capture_output=True, text=True, timeout=180, stdin=subprocess.DEVNULL,
                              env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
        output = (proc.stdout + proc.stderr).strip()
        with self.lock:
            self.publish = {"state": "done" if proc.returncode == 0 else "error", "city": city, "output": output[-1500:]}
        print(f"[viewer_server] publish {city}: exit {proc.returncode}\n{output}")


class Handler(SimpleHTTPRequestHandler):
    jobs: Jobs

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, status: int, payload: dict) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.split("?")[0] == "/api/status":
            self._json(200, self.jobs.snapshot())
            return
        super().do_GET()

    def do_POST(self):
        path = self.path.split("?")[0]
        if not self.headers.get("Content-Type", "").startswith("application/json"):
            self._json(415, {"error": "Content-Type must be application/json"})
            return
        try:
            length = min(int(self.headers.get("Content-Length", "0")), 64_000)
            data = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            self._json(400, {"error": "invalid JSON"})
            return
        if path == "/api/plan":
            prompt = str(data.get("prompt", "")).strip()
            if not prompt or len(prompt) > MAX_PROMPT:
                self._json(400, {"error": f"Escribe el pedido (máximo {MAX_PROMPT} caracteres)."})
            elif not self.jobs.start_plan(prompt):
                self._json(409, {"error": "Ya hay un pedido en curso; espera a que termine."})
            else:
                self._json(202, self.jobs.snapshot())
        elif path == "/api/publish":
            city = str(data.get("city", "")).strip()[:80]
            if not city:
                self._json(400, {"error": "Falta el nombre de la ciudad."})
            elif not ROUTE_PATH.exists():
                self._json(400, {"error": "Todavía no hay ruta generada para publicar."})
            else:
                threading.Thread(target=self.jobs.run_publish, args=(city,), daemon=True).start()
                self._json(202, {"ok": True})
        else:
            self._json(404, {"error": "unknown endpoint"})

    def log_message(self, fmt, *args):
        # Only log API calls (not every file, 404 or the status polling). args are
        # not always strings (log_error passes an HTTPStatus), so format first.
        try:
            line = fmt % args
        except (TypeError, ValueError):
            return
        if "/api/" in line and "/api/status" not in line:
            super().log_message("%s", line)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--planner-url", default=send_request.DEFAULT_URL)
    args = parser.parse_args()

    Handler.jobs = Jobs(args.planner_url)
    server = ThreadingHTTPServer((args.host, args.port), functools.partial(Handler, directory=str(VIEWER)))
    print(f"Viewer + API on http://{args.host}:{args.port}  (Planner: {args.planner_url})")
    print("In Cloud Shell: Web Preview → Preview on port", args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())

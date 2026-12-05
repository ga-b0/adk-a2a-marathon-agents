"""Tests for the deterministic parts of the system.

No Google Cloud credentials needed: these cover the pieces that don't call
Gemini (distance check, heuristic evaluator, readiness checklist, route tool,
session cache). Run with:  uv run pytest
"""

import importlib.util
import json
import pathlib
import time

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]


def _load_route_tools():
    path = ROOT / "src/planner_agent/skills/route-planning/tools.py"
    spec = importlib.util.spec_from_file_location("route_planning_tools", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# --- Evaluator -------------------------------------------------------------

def test_criterion_weights_sum_to_one():
    from src.planner_agent.evaluator.agent import CRITERION_WEIGHTS
    assert sum(CRITERION_WEIGHTS.values()) == pytest.approx(1.0)


@pytest.mark.parametrize(
    "text, expected",
    [
        ("The route is 26.2 miles long", 100.0),
        ("Total distance: 42.195 km", 100.0),
        ("Route covers 26.4 miles", 60.0),
        ("Route covers 24 miles", 1.0),
        ("A 45 km course", 1.0),
    ],
)
def test_distance_compliance(text, expected):
    from src.planner_agent.evaluator.tools import _check_distance_compliance_logic
    assert _check_distance_compliance_logic(text)["score"] == expected


async def test_evaluate_plan_heuristic_fallback(monkeypatch):
    monkeypatch.delenv("GOOGLE_CLOUD_PROJECT", raising=False)
    from src.planner_agent.evaluator.tools import evaluate_plan

    plan = (ROOT / "examples/sample_plan.md").read_text()
    result = await evaluate_plan(json.dumps({"user_intent": "Scenic San Salvador marathon", "proposed_plan": plan}))
    assert result["eval_method"] == "heuristic"
    assert set(result["scores"]) == {
        "safety_compliance", "community_impact", "logistics_completeness",
        "financial_viability", "participant_experience", "intent_alignment",
        "distance_compliance",
    }
    assert 0 <= result["overall_score"] <= 100


async def test_evaluate_plan_invalid_json():
    from src.planner_agent.evaluator.tools import evaluate_plan
    result = await evaluate_plan("not json")
    assert result["eval_method"] == "error" and result["passed"] is False


# --- Simulator -------------------------------------------------------------

async def test_readiness_complete_plan():
    from src.simulator_agent.agent.tools import check_plan_readiness
    result = await check_plan_readiness((ROOT / "examples/sample_plan.md").read_text())
    assert result["missing_elements"] == []
    assert result["readiness_score"] == 1.0


async def test_readiness_incomplete_plan():
    from src.simulator_agent.agent.tools import check_plan_readiness
    result = await check_plan_readiness("A fun run through the park.")
    assert "water_stations" in result["missing_elements"]
    assert result["readiness_score"] < 0.5


# --- Route planning --------------------------------------------------------

@pytest.mark.parametrize("theme", ["scenic", "fast"])
@pytest.mark.parametrize("city", ["Las Vegas", "Madrid", "Tegucigalpa", "San Pedro Sula", "San Salvador", "Unknown City"])
def test_route_is_exactly_a_marathon(city, theme):
    tools = _load_route_tools()
    route = tools.plan_marathon_route(city, ["Landmark A", "Landmark B"], theme)
    assert route["distance_km"] == pytest.approx(42.195, abs=0.01)
    assert route["geojson"]["type"] == "FeatureCollection"
    kinds = {f["properties"].get("kind") for f in route["geojson"]["features"]}
    assert {"start_finish", "landmark", "water_station", "medical_tent"} <= kinds


# --- Session cache ---------------------------------------------------------

def test_ttl_cache_expires():
    from src.planner_agent.services.session_manager import TTLCache
    cache = TTLCache(maxsize=10, ttl=1)
    cache.set("ctx", "session-1")
    assert cache.get("ctx") == "session-1"
    time.sleep(1.1)
    assert cache.get("ctx") is None


def test_ttl_cache_evicts_when_full():
    from src.planner_agent.services.session_manager import TTLCache
    cache = TTLCache(maxsize=3, ttl=60)
    for i in range(4):
        cache.set(f"k{i}", i)
    assert len(cache._cache) <= 3


# --- City resolution -------------------------------------------------------

@pytest.mark.parametrize(
    "text, expected",
    [
        ("San Pedro Sula", "san pedro sula"),
        ("San Pedro Sula, Honduras", "san pedro sula"),
        ("SAN PEDRO SULA", "san pedro sula"),
        ("SPS", "san pedro sula"),
        ("Tegucigalpa, Honduras", "tegucigalpa"),
        ("Bogotá", "bogota"),
        ("Ciudad de México", "ciudad de mexico"),
        ("San Salvador, El Salvador", "san salvador"),
    ],
)
def test_resolve_city_accepts_free_text(text, expected):
    tools = _load_route_tools()
    matched, center = tools.resolve_city(text)
    assert matched == expected
    assert center == tools.CITY_CENTERS[expected]


def test_unknown_city_is_flagged_not_hidden():
    tools = _load_route_tools()
    route = tools.plan_marathon_route("Guatemala City")
    assert route["location_source"] == "default_center"
    assert route["summary"].startswith("WARNING")
    known = tools.plan_marathon_route("San Pedro Sula, Honduras")
    assert known["location_source"] == "known_city"
    assert not known["summary"].startswith("WARNING")


SPANISH_PLAN = """Plan de la maratón de San Salvador: ruta de 42.195 km con línea de salida
y línea de meta en el Parque Central. Estaciones de agua cada 2.5 km, carpas médicas y
primeros auxilios, cronometraje con chip, carriles de emergencia para ambulancias.
Presupuesto USD 1.5M, cronograma del día de la carrera y protocolo de calor."""


def test_simulator_accepts_a_plan_written_in_spanish():
    import asyncio
    from src.simulator_agent.agent.tools import check_plan_readiness

    result = asyncio.run(check_plan_readiness(SPANISH_PLAN))
    assert result["readiness_score"] == 1.0, result


def test_distance_check_understands_kilometros():
    from src.planner_agent.evaluator.tools import _check_distance_compliance_logic

    exact = _check_distance_compliance_logic("Ruta de 42.195 km")["score"]
    assert _check_distance_compliance_logic("Ruta de 42.195 kilómetros")["score"] == exact
    assert _check_distance_compliance_logic("Ruta de 45 kilómetros")["score"] < exact


def test_route_lists_station_km_marks_and_accepts_a_water_interval():
    tools = _load_route_tools()
    normal = tools.plan_marathon_route("San Salvador")
    hot = tools.plan_marathon_route("San Salvador", water_interval_km=2.5)
    assert normal["water_station_km"][:2] == [5.0, 10.0]
    assert len(normal["water_station_km"]) == normal["water_stations"]
    assert len(hot["water_station_km"]) > len(normal["water_station_km"])
    assert normal["medical_tent_km"][-1] == pytest.approx(42.195)


async def test_simulator_decides_approval_in_code():
    from src.simulator_agent.agent.tools import check_plan_readiness

    no_timeline = await check_plan_readiness(SPANISH_PLAN.replace("cronograma del día de la carrera", "notas"))
    assert no_timeline["approved"] is True
    assert no_timeline["recommendations"] == ["timeline_included"]

    no_timing = await check_plan_readiness(SPANISH_PLAN.replace("cronometraje con chip", "salidas por olas"))
    assert no_timing["approved"] is False
    assert no_timing["blockers"] == ["timing_system"]


def test_planner_instruction_single_pass_by_default():
    from src.planner_agent.agent.prompts import build_instruction

    text = build_instruction(0)
    assert "SINGLE PASS ONLY" in text
    assert "ITERATE" not in text


def test_planner_instruction_with_revisions():
    from src.planner_agent.agent.prompts import build_instruction

    text = build_instruction(2)
    assert "SINGLE PASS ONLY" not in text
    assert "At most 2 revision(s), so at most 3 evaluations" in text
    assert "revise and re-send (up to 2 time(s))" in text


@pytest.mark.parametrize("raw, expected", [("", 0), ("0", 0), ("1", 1), ("7", 3), ("-1", 0)])
def test_planner_revisions_env(monkeypatch, raw, expected):
    from src.planner_agent.agent import config

    monkeypatch.setenv("PLANNER_REVISIONS", raw)
    assert config._read_revisions() == expected

"""Publish the route GeoJSON as an A2A artifact (`marathon_route`).

NOT IN THE CODELAB
------------------
The codelab's Planner answers only with text, so the route geometry never
reaches the client. Here, when an ADK event carries the GeoJSON that
`stash_route_geojson` put in the session state, the A2A server also sends a
`TaskArtifactUpdateEvent` with a DataPart:

    artifacts: [
      {"name": "marathon_route", "parts": [{"kind": "data", "data": {<FeatureCollection>}}]},
      {"parts": [{"kind": "text", "text": "<the plan>"}]}
    ]

The artifact id is fixed per task, so if the Planner draws the route again
(for example while revising the plan) the client gets the latest route only.
"""

from __future__ import annotations

from typing import Any

from a2a.types import Artifact, DataPart, Part, TaskArtifactUpdateEvent

from ..agent.route_output import ROUTE_ARTIFACT_NAME, ROUTE_STATE_KEY


def route_from_adk_event(adk_event: Any) -> dict[str, Any] | None:
    """The GeoJSON this ADK event wrote to the session state, if any."""
    actions = getattr(adk_event, "actions", None)
    delta = getattr(actions, "state_delta", None) or {}
    route = delta.get(ROUTE_STATE_KEY)
    return route if isinstance(route, dict) else None


def build_route_artifact_event(task_id: str, context_id: str, geojson: dict[str, Any]) -> TaskArtifactUpdateEvent:
    return TaskArtifactUpdateEvent(
        task_id=task_id,
        context_id=context_id,
        append=False,
        last_chunk=True,
        artifact=Artifact(
            artifact_id=f"{ROUTE_ARTIFACT_NAME}-{task_id}",
            name=ROUTE_ARTIFACT_NAME,
            description="Marathon route as a GeoJSON FeatureCollection (route, start/finish, "
                        "landmarks, water stations, medical tents).",
            parts=[Part(root=DataPart(data=geojson, metadata={"mime_type": "application/geo+json"}))],
        ),
    )


async def _after_event(executor_context: Any, a2a_event: Any, adk_event: Any):
    route = route_from_adk_event(adk_event)
    task_id = getattr(a2a_event, "task_id", None)
    context_id = getattr(a2a_event, "context_id", None)
    if route is None or not task_id or not context_id:
        return a2a_event
    return [a2a_event, build_route_artifact_event(task_id, context_id, route)]


def route_artifact_interceptor():
    """ExecuteInterceptor for ADK's A2aAgentExecutor (local server)."""
    from google.adk.a2a.executor.config import ExecuteInterceptor

    return ExecuteInterceptor(after_event=_after_event)

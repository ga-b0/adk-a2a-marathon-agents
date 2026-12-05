"""Keep the route GeoJSON out of the model's context and hand it to the client.

NOT IN THE CODELAB
------------------
`plan_marathon_route` returns the whole route as GeoJSON (hundreds of
coordinates). The Planner does not need them to write the plan, but a 3D viewer
does. So, after the tool runs:

1. `stash_route_geojson` (an ADK `after_tool_callback`) moves the GeoJSON into
   the session state under ROUTE_STATE_KEY and gives the model the rest of the
   result (distance, km marks, elevation, summary).
2. The A2A server publishes that state as an extra task artifact named
   ROUTE_ARTIFACT_NAME with a DataPart (see runtime/route_artifact.py), next to
   the `marathon_plan` text. `scripts/send_request.py --save-geojson` saves it.
"""

from __future__ import annotations

from typing import Any

ROUTE_TOOL_NAME = "plan_marathon_route"
ROUTE_STATE_KEY = "marathon_route_geojson"
ROUTE_ARTIFACT_NAME = "marathon_route"


def stash_route_geojson(tool: Any, args: dict[str, Any], tool_context: Any,
                        tool_response: Any) -> dict[str, Any] | None:
    """after_tool_callback: store the GeoJSON in state, return the slim result."""
    if getattr(tool, "name", None) != ROUTE_TOOL_NAME:
        return None
    if not isinstance(tool_response, dict) or "geojson" not in tool_response:
        return None
    tool_context.state[ROUTE_STATE_KEY] = tool_response["geojson"]
    slim = {k: v for k, v in tool_response.items() if k != "geojson"}
    slim["geojson"] = (f"Sent to the client as the '{ROUTE_ARTIFACT_NAME}' artifact "
                       "for the 3D viewer; not needed to write the plan.")
    return slim

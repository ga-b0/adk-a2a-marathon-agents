/* Visor 3D de la maratón (CesiumJS).
 *
 * Reads the route GeoJSON produced by plan_marathon_route (the `marathon_route`
 * A2A artifact, saved by `scripts/send_request.py --save-geojson`) and shows:
 *   - the course over the city: Google Photorealistic 3D Tiles, OSM buildings
 *     with terrain, or a flat OpenStreetMap map when there are no tokens;
 *   - start/finish, landmarks, water stations and medical tents;
 *   - the elevation profile, a fly-through and a click-to-Street-View card;
 *   - a simulation of the field: thousands of runners with different paces,
 *     slower on climbs, to see crowding at the start and at water stations.
 */
"use strict";

(() => {
  const C = window.Cesium;
  const $ = (id) => document.getElementById(id);
  const TOKENS_KEY = "maraton-viewer-tokens";
  const MAX_DOTS = 2500;          // runners drawn; each dot stands for n / MAX_DOTS runners
  const START_SPREAD_S = 15 * 60; // time for the whole field to cross the start mat
  const SIM_MAX_S = 9 * 3600;

  // ---------------------------------------------------------------- config
  function storedTokens() {
    try { return JSON.parse(localStorage.getItem(TOKENS_KEY) || "{}"); } catch { return {}; }
  }
  const cfg = { cesiumIonToken: "", googleMapsApiKey: "", ...(window.MARATON_VIEWER_CONFIG || {}), ...storedTokens() };
  const hasIon = Boolean(cfg.cesiumIonToken);
  const hasGoogle = Boolean(cfg.googleMapsApiKey);
  const params = new URLSearchParams(location.search);
  let sceneMode = params.get("scene") || (hasIon || hasGoogle ? "google" : "flat");
  if (sceneMode === "google" && !hasIon && !hasGoogle) sceneMode = "flat";
  if (sceneMode === "osm3d" && !hasIon) sceneMode = "flat";
  if (hasIon) C.Ion.defaultAccessToken = cfg.cesiumIonToken;

  // ---------------------------------------------------------------- viewer
  const viewer = new C.Viewer("cesium", {
    baseLayer: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    animation: false,
    timeline: false,
    fullscreenButton: false,
    infoBox: false,
    selectionIndicator: false,
    terrainProvider: new C.EllipsoidTerrainProvider(),
  });
  viewer.scene.globe.baseColor = C.Color.fromCssColorString("#1b2230");

  let tilesetPromise = Promise.resolve(null);
  async function setupScene() {
    const note = $("scene-note");
    $("scene-select").value = sceneMode;
    for (const opt of $("scene-select").options) {
      const needsToken = (opt.value === "google" && !hasIon && !hasGoogle) || (opt.value === "osm3d" && !hasIon);
      opt.textContent = opt.textContent.replace(/ · necesita token$/, "") + (needsToken ? " · necesita token" : "");
    }
    try {
      if (sceneMode === "google") {
        viewer.scene.globe.show = false;
        tilesetPromise = C.createGooglePhotorealistic3DTileset({
          key: hasGoogle ? cfg.googleMapsApiKey : undefined, // without a key Cesium uses ion's copy
          onlyUsingWithGoogleGeocoder: true,
        });
        viewer.scene.primitives.add(await tilesetPromise);
        note.textContent = `Ciudad fotorrealista de Google${hasGoogle ? " (Map Tiles API)" : " vía Cesium ion"}. ` +
          "Si no hay cobertura 3D en la zona, prueba Edificios OSM + relieve.";
      } else if (sceneMode === "osm3d") {
        viewer.imageryLayers.add(C.ImageryLayer.fromWorldImagery({ style: C.IonWorldImageryStyle.AERIAL_WITH_LABELS }));
        viewer.scene.setTerrain(C.Terrain.fromWorldTerrain());
        viewer.scene.globe.depthTestAgainstTerrain = true;
        tilesetPromise = C.createOsmBuildingsAsync();
        viewer.scene.primitives.add(await tilesetPromise);
        note.textContent = "Relieve y edificios de OpenStreetMap (Cesium ion) con foto satelital.";
      } else {
        viewer.imageryLayers.add(new C.ImageryLayer(new C.OpenStreetMapImageryProvider({ url: "https://tile.openstreetmap.org/" })));
        note.textContent = hasIon || hasGoogle
          ? "Mapa plano de OpenStreetMap."
          : "Mapa plano de OpenStreetMap. Para ver la ciudad en 3D agrega un token de Cesium ion (abajo, en Tokens).";
      }
    } catch (err) {
      console.error(err);
      note.textContent = `No se pudo cargar la escena (${err.message || err}). Revisa el token o elige otra vista.`;
    }
  }

  $("scene-select").addEventListener("change", (e) => {
    const v = e.target.value;
    if ((v === "google" && !hasIon && !hasGoogle) || (v === "osm3d" && !hasIon)) {
      e.target.value = sceneMode;
      const box = document.querySelector("details");
      box.open = true;
      box.scrollIntoView({ behavior: "smooth", block: "center" });
      $("tok-ion").focus();
      $("scene-note").textContent = "Para la vista 3D pega tu token de Cesium ion abajo (gratis en ion.cesium.com/tokens) y presiona «Guardar y recargar».";
      return;
    }
    params.set("scene", v);
    location.search = params.toString();
  });

  // ---------------------------------------------------------------- geometry
  const R_KM = 6371.0088;
  const rad = (d) => (d * Math.PI) / 180;
  function haversineKm(a, b) { // a, b = [lng, lat]
    const dLat = rad(b[1] - a[1]), dLng = rad(b[0] - a[0]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
    return 2 * R_KM * Math.asin(Math.sqrt(h));
  }
  function bearing(a, b) { // radians clockwise from north, like Cesium heading
    return Math.atan2((b[0] - a[0]) * Math.cos(rad(a[1])), b[1] - a[1]);
  }
  function upperIndex(arr, v) { // first index i with arr[i] > v (arr ascending)
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] <= v) lo = mid + 1; else hi = mid; }
    return lo;
  }

  // ---------------------------------------------------------------- route model
  let route = null;
  let heightOffset = 0; // DEM (above sea level) -> scene heights (ellipsoid), measured per scene

  function buildRoute(geojson) {
    const feats = (geojson && geojson.features) || [];
    const lineF = feats.find((f) => f.geometry && f.geometry.type === "LineString");
    if (!lineF) throw new Error("El GeoJSON no tiene una LineString con la ruta.");
    const coords = lineF.geometry.coordinates.map((c) => [Number(c[0]), Number(c[1])]);
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversineKm(coords[i - 1], coords[i]));
    const props = lineF.properties || {};
    const length = cum[cum.length - 1];
    const prof = Array.isArray(props.elevation_profile) && props.elevation_profile.length > 1 ? props.elevation_profile : null;

    const r = { coords, cum, length, props, name: props.name || "Maratón", profile: null, points: [] };
    if (prof) {
      const scale = length / prof[prof.length - 1][0];
      r.profile = { km: prof.map((p) => p[0] * scale), h: prof.map((p) => p[1]) };
    }
    for (const f of feats) {
      if (!f.geometry || f.geometry.type !== "Point") continue;
      const p = f.properties || {};
      const [lng, lat] = f.geometry.coordinates;
      const km = typeof p.km === "number" ? p.km : nearestOnRoute(r, lng, lat).km;
      r.points.push({ ...p, kind: p.kind || "point", name: p.name || p.kind || "Punto", lng, lat, km });
    }
    r.points.sort((a, b) => a.km - b.km);
    r.start = r.points.find((p) => p.kind === "start_finish") || { name: "Salida / Meta", lng: coords[0][0], lat: coords[0][1], km: 0 };
    r.landmarks = r.points.filter((p) => p.kind === "landmark");
    r.water = r.points.filter((p) => p.kind === "water_station");
    r.medical = r.points.filter((p) => p.kind === "medical_tent");
    return r;
  }

  function nearestOnRoute(r, lng, lat) {
    let best = { d: Infinity, km: 0, i: 0 };
    for (let i = 0; i < r.coords.length; i++) {
      const d = haversineKm(r.coords[i], [lng, lat]);
      if (d < best.d) best = { d, km: r.cum[i], i };
    }
    return best;
  }

  function lngLatAt(km) {
    const { coords, cum } = route;
    km = Math.max(0, Math.min(route.length, km));
    const i = Math.min(Math.max(upperIndex(cum, km) - 1, 0), coords.length - 2);
    const seg = cum[i + 1] - cum[i] || 1;
    const t = (km - cum[i]) / seg;
    return [coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t, coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t];
  }

  function elevationAt(km) {
    if (!route.profile) return null;
    const { km: ks, h } = route.profile;
    const i = Math.min(Math.max(upperIndex(ks, km) - 1, 0), ks.length - 2);
    const t = (km - ks[i]) / (ks[i + 1] - ks[i] || 1);
    return h[i] + (h[i + 1] - h[i]) * Math.max(0, Math.min(1, t));
  }

  function sceneHeightAt(km) {
    if (sceneMode === "flat") return 1;
    const e = elevationAt(km);
    return (e === null ? 0 : e) + heightOffset + 2;
  }

  let vertexPositions = [];
  function rebuildVertexPositions() {
    vertexPositions = route.coords.map((c, i) => C.Cartesian3.fromDegrees(c[0], c[1], sceneHeightAt(route.cum[i])));
  }

  function positionAt(km, result) {
    const { cum } = route;
    km = Math.max(0, Math.min(route.length, km));
    const i = Math.min(Math.max(upperIndex(cum, km) - 1, 0), cum.length - 2);
    const t = (km - cum[i]) / (cum[i + 1] - cum[i] || 1);
    return C.Cartesian3.lerp(vertexPositions[i], vertexPositions[i + 1], t, result || new C.Cartesian3());
  }

  function headingAt(km) {
    return bearing(lngLatAt(Math.max(0, km - 0.03)), lngLatAt(Math.min(route.length, km + 0.07)));
  }

  // Measure how far the scene surface is from the DEM (geoid + model offsets).
  async function calibrateHeights() {
    heightOffset = 0;
    if (sceneMode === "flat" || !route.profile) return;
    try {
      const kms = Array.from({ length: 12 }, (_, i) => (route.length * (i + 0.5)) / 12);
      const cartos = kms.map((km) => { const [lng, lat] = lngLatAt(km); return C.Cartographic.fromDegrees(lng, lat); });
      let sampled;
      if (sceneMode === "google") {
        await tilesetPromise;
        sampled = await withTimeout(viewer.scene.sampleHeightMostDetailed(cartos), 20000);
      } else {
        sampled = await withTimeout(C.sampleTerrainMostDetailed(viewer.terrainProvider, cartos), 20000);
      }
      const diffs = sampled.map((c, i) => c.height - elevationAt(kms[i])).filter(Number.isFinite).sort((a, b) => a - b);
      if (diffs.length) heightOffset = diffs[Math.floor(diffs.length / 2)];
    } catch (err) {
      console.warn("Height calibration skipped:", err);
    }
    rebuildVertexPositions();
  }
  function withTimeout(promise, ms) {
    return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
  }

  // ---------------------------------------------------------------- drawing
  const COLORS = {
    route: C.Color.fromCssColorString("#ff6a2b"),
    start: C.Color.fromCssColorString("#3ddc84"),
    landmark: C.Color.fromCssColorString("#ffc94a"),
    water: C.Color.fromCssColorString("#3aa0ff"),
    medical: C.Color.fromCssColorString("#ff4d5e"),
  };
  let hoverEntity = null;

  function addMarker(p, color, text, size, maxDistance, info) {
    const e = viewer.entities.add({
      position: C.Cartesian3.fromDegrees(p.lng, p.lat),
      point: {
        pixelSize: size, color, outlineColor: C.Color.WHITE, outlineWidth: 2,
        heightReference: C.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text, show: true, font: "600 13px system-ui, sans-serif", fillColor: C.Color.WHITE,
        showBackground: true, backgroundColor: C.Color.fromCssColorString("#0b0e13").withAlpha(0.75),
        pixelOffset: new C.Cartesian2(0, -14), verticalOrigin: C.VerticalOrigin.BOTTOM,
        heightReference: C.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY,
        distanceDisplayCondition: new C.DistanceDisplayCondition(0, maxDistance),
      },
    });
    e.markerInfo = info;
    return e;
  }

  // Labels close together (the historic center, a water station and a traffic
  // control at the same km) pile up. A few times a second, hide each label that
  // would cover a more important one: start > landmarks > medical > the rest
  // (the order of their display distance). The dots stay and are clickable.
  let declutterAt = 0;
  viewer.scene.postRender.addEventListener(() => {
    const now = performance.now();
    if (now - declutterAt < 200) return;
    declutterAt = now;
    const cam = viewer.camera.positionWC;
    const items = viewer.entities.values.filter((e) => e.label)
      .map((e) => ({ e, prio: e.label.distanceDisplayCondition.getValue().far }))
      .sort((a, b) => b.prio - a.prio);
    const placed = [];
    for (const { e, prio } of items) {
      const pos = e.position.getValue(viewer.clock.currentTime);
      const xy = pos && C.Cartesian3.distance(cam, pos) <= prio && C.SceneTransforms.worldToWindowCoordinates(viewer.scene, pos);
      if (!xy) continue; // off screen or too far: Cesium hides it anyway
      const w = e.label.text.getValue().length * 7.2 + 12;
      const box = { x0: xy.x - w / 2, x1: xy.x + w / 2, y0: xy.y - 36, y1: xy.y - 12 };
      const hit = placed.some((b) => box.x0 < b.x1 && box.x1 > b.x0 && box.y0 < b.y1 && box.y1 > b.y0);
      if (e.label.show.getValue() === hit) e.label.show = !hit;
      if (!hit) placed.push(box);
    }
  });

  function drawRoute() {
    viewer.entities.removeAll();
    viewer.entities.add({
      polyline: {
        // Flat map: a plain line 1 m up. 3D scenes: draped over terrain / buildings.
        positions: sceneMode === "flat" ? vertexPositions : C.Cartesian3.fromDegreesArray(route.coords.flat()),
        width: 6, clampToGround: sceneMode !== "flat", material: COLORS.route,
      },
    });
    const s = route.start;
    addMarker(s, COLORS.start, `Salida / Meta · ${s.name}`, 14, 60000, { ...s, title: "Salida y meta" });
    route.landmarks.forEach((p) => addMarker(p, COLORS.landmark, `${p.name} · km ${p.km.toFixed(1)}`, 11, 25000, { ...p, title: p.name }));
    route.water.forEach((p) => addMarker(p, COLORS.water, `Agua km ${p.km}`, 8, 6000, { ...p, title: `Puesto de agua · km ${p.km}` }));
    route.medical.forEach((p) => addMarker(p, COLORS.medical, `Médico km ${p.km}`, 9, 9000, { ...p, title: `Carpa médica · km ${p.km}` }));
    hoverEntity = viewer.entities.add({
      show: false,
      position: C.Cartesian3.fromDegrees(s.lng, s.lat),
      point: { pixelSize: 14, color: C.Color.WHITE, outlineColor: COLORS.route, outlineWidth: 3, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    });
  }

  function overview(duration = 1.5) {
    stopCamera();
    const bs = C.BoundingSphere.fromPoints(vertexPositions);
    viewer.camera.flyToBoundingSphere(bs, {
      offset: new C.HeadingPitchRange(0, C.Math.toRadians(-50), Math.max(bs.radius * 2.4, 3000)),
      duration,
    });
  }

  function flyToKm(km, range = 700) {
    stopCamera();
    viewer.camera.flyToBoundingSphere(new C.BoundingSphere(positionAt(km), 30), {
      offset: new C.HeadingPitchRange(headingAt(km), C.Math.toRadians(-30), range),
      duration: 1.2,
    });
  }

  // ---------------------------------------------------------------- sidebar
  const fmtKm = (km) => `${km.toFixed(km < 10 ? 2 : 1)} km`;
  function streetViewUrl(lat, lng, headingRad) {
    const h = headingRad === undefined ? "" : `&heading=${Math.round(((C.Math.toDegrees(headingRad) % 360) + 360) % 360)}`;
    return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat.toFixed(6)},${lng.toFixed(6)}${h}`;
  }
  function osmUrl(lat, lng) {
    return `https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lng.toFixed(6)}#map=18/${lat.toFixed(6)}/${lng.toFixed(6)}`;
  }
  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "onclick") node.addEventListener("click", v);
      else node.setAttribute(k, v);
    }
    for (const c of children) node.append(c);
    return node;
  }
  function link(href, text) { return el("a", { href, target: "_blank", rel: "noopener" }, text); }

  function renderSidebar(sourceLabel) {
    const p = route.props;
    $("route-title").textContent = route.name;
    const engine = p.route_engine === "osm" ? `calles reales (OpenStreetMap, red ${p.routing_profile || "car"})`
      : "cuadrícula sintética (no son calles reales)";
    $("route-subtitle").textContent = `Ruta: ${engine}. Archivo: ${sourceLabel}.`;

    const e = p.elevation;
    const stats = [
      [fmtKm(route.length), "distancia"],
      [e ? `+${e.gain_m} m` : "—", "desnivel positivo"],
      [e ? `${e.min_m}–${e.max_m} m` : "—", "altitud"],
      [p.out_and_back_km ? fmtKm(p.out_and_back_km) : "—", "ida y vuelta"],
      [String(route.water.length), "puestos de agua"],
      [String(route.medical.length), "carpas médicas"],
    ];
    $("stats").replaceChildren(...stats.map(([v, l]) => el("div", { class: "stat" }, el("b", {}, v), el("span", {}, l))));

    const items = [route.start, ...route.landmarks].map((lm) => {
      const meta = el("div", { class: "meta" },
        `km ${lm.km.toFixed(2)}${typeof lm.offset_m === "number" ? ` · a ${lm.offset_m} m de la ruta` : ""} `,
        el("br"),
        link(streetViewUrl(lm.lat, lm.lng), "Street View"),
        lm.maps_url ? link(lm.maps_url, "Ficha del lugar") : link(osmUrl(lm.lat, lm.lng), "OpenStreetMap"),
      );
      return el("li", {}, el("button", { class: "link", type: "button", onclick: () => flyToKm(lm.km, 500) },
        lm === route.start ? `${lm.name} (salida y meta)` : lm.name), meta);
    });
    $("landmarks").replaceChildren(...items);

    $("attribution").textContent = p.attribution ||
      (p.route_engine === "osm" ? "© OpenStreetMap contributors" : "Ruta sintética generada por plan_marathon_route.");
  }

  // ---------------------------------------------------------------- elevation profile
  const svg = $("profile-svg");
  const tip = $("profile-tip");
  const NS = "http://www.w3.org/2000/svg";
  let prof = null; // drawing scales

  function svgEl(tag, attrs) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  }

  function drawProfile() {
    const W = svg.clientWidth || 800, H = svg.clientHeight || 170;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.replaceChildren();
    const pad = { l: 46, r: 14, t: 16, b: 24 };
    const x = (km) => pad.l + (km / route.length) * (W - pad.l - pad.r);
    let lo = 0, hi = 1;
    if (route.profile) {
      lo = Math.min(...route.profile.h); hi = Math.max(...route.profile.h);
      const m = Math.max(10, (hi - lo) * 0.12); lo -= m; hi += m;
    }
    const y = (h) => pad.t + (1 - (h - lo) / (hi - lo)) * (H - pad.t - pad.b);
    prof = { x, y, pad, W, H };

    svg.append(svgEl("g", { id: "density" }));
    if (route.profile) {
      const { km, h } = route.profile;
      const line = km.map((k, i) => `${i ? "L" : "M"}${x(k).toFixed(1)},${y(h[i]).toFixed(1)}`).join("");
      svg.append(svgEl("path", { d: `${line}L${x(route.length)},${H - pad.b}L${x(0)},${H - pad.b}Z`, fill: "#ff6a2b22" }));
      svg.append(svgEl("path", { d: line, fill: "none", stroke: "#ff6a2b", "stroke-width": 2 }));
      for (const v of [Math.round(lo + (hi - lo) * 0.1), Math.round(hi - (hi - lo) * 0.1)]) {
        const t = svgEl("text", { x: 6, y: y(v) + 4, fill: "#9aa4b5", "font-size": 11 }); t.textContent = `${v} m`; svg.append(t);
      }
    } else {
      const t = svgEl("text", { x: W / 2, y: H / 2, fill: "#9aa4b5", "font-size": 13, "text-anchor": "middle" });
      t.textContent = "Sin altimetría: esta ruta no trae perfil de elevación (genérala con ROUTE_ENGINE=osm).";
      svg.append(t);
    }
    for (let k = 0; k <= route.length; k += 5) {
      const t = svgEl("text", { x: x(k), y: H - 7, fill: "#9aa4b5", "font-size": 11, "text-anchor": "middle" });
      t.textContent = `${k}`; svg.append(t);
      svg.append(svgEl("line", { x1: x(k), x2: x(k), y1: pad.t, y2: H - pad.b, stroke: "#2a3140" }));
    }
    const baseY = H - pad.b;
    route.water.forEach((p) => svg.append(svgEl("circle", { cx: x(p.km), cy: baseY - 5, r: 3.5, fill: "#3aa0ff" })));
    route.medical.forEach((p) => svg.append(svgEl("rect", { x: x(p.km) - 3.5, y: baseY - 18, width: 7, height: 7, fill: "#ff4d5e" })));
    route.landmarks.forEach((p) => {
      const h = elevationAt(p.km);
      const cy = h === null ? pad.t + 10 : y(h);
      svg.append(svgEl("circle", { cx: x(p.km), cy, r: 4.5, fill: "#ffc94a", stroke: "#11151c", "stroke-width": 1.5 }));
    });
    svg.append(svgEl("line", { id: "cursor", x1: 0, x2: 0, y1: pad.t, y2: baseY, stroke: "#fff", "stroke-width": 1, visibility: "hidden" }));
  }

  function kmFromSvgEvent(ev) {
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * prof.W;
    return Math.max(0, Math.min(route.length, ((px - prof.pad.l) / (prof.W - prof.pad.l - prof.pad.r)) * route.length));
  }

  svg.addEventListener("mousemove", (ev) => {
    if (!route || !prof) return;
    const km = kmFromSvgEvent(ev);
    const cursor = svg.querySelector("#cursor");
    cursor.setAttribute("x1", prof.x(km)); cursor.setAttribute("x2", prof.x(km)); cursor.setAttribute("visibility", "visible");
    const h = elevationAt(km);
    const near = route.points.filter((p) => Math.abs(p.km - km) < route.length / 150).map((p) => p.name);
    tip.textContent = `km ${km.toFixed(2)}${h === null ? "" : ` · ${Math.round(h)} m`}${near.length ? ` · ${near.join(", ")}` : ""}`;
    tip.hidden = false;
    const rect = svg.getBoundingClientRect();
    tip.style.left = `${Math.min(ev.clientX - rect.left + 12, rect.width - tip.offsetWidth - 8)}px`;
    hoverEntity.position = positionAt(km);
    hoverEntity.show = true;
  });
  svg.addEventListener("mouseleave", () => {
    tip.hidden = true;
    if (hoverEntity) hoverEntity.show = false;
    const cursor = svg.querySelector("#cursor");
    if (cursor) cursor.setAttribute("visibility", "hidden");
  });
  svg.addEventListener("click", (ev) => { if (route) flyToKm(kmFromSvgEvent(ev)); });
  new ResizeObserver(() => { if (route) drawProfile(); }).observe(svg);

  // ---------------------------------------------------------------- click on the map
  const card = $("pick-card");
  function showCard(title, lines, lat, lng, headingRad) {
    const closeBtn = el("button", { class: "close", type: "button", "aria-label": "Cerrar", onclick: () => { card.hidden = true; } }, "✕");
    card.replaceChildren(
      closeBtn, el("h3", {}, title), ...lines.map((l) => el("div", {}, l)),
      el("div", { class: "links" }, link(streetViewUrl(lat, lng, headingRad), "Ver en Street View"),
        link(`https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lng.toFixed(6)}`, "Google Maps"),
        link(osmUrl(lat, lng), "OpenStreetMap")),
    );
    card.hidden = false;
  }

  const handler = new C.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction((click) => {
    if (!route) return;
    const picked = viewer.scene.pick(click.position);
    const info = picked && picked.id && picked.id.markerInfo;
    if (info) {
      const lines = [`km ${Number(info.km).toFixed(2)}`];
      if (info.address) lines.push(info.address);
      if (typeof info.offset_m === "number") lines.push(`A ${info.offset_m} m de la ruta`);
      if (info.source) lines.push(`Fuente: ${info.source}`);
      showCard(info.title || info.name, lines, info.lat, info.lng, headingAt(info.km));
      return;
    }
    let cart = sceneMode !== "flat" && viewer.scene.pickPositionSupported ? viewer.scene.pickPosition(click.position) : undefined;
    if (!cart) cart = viewer.camera.pickEllipsoid(click.position);
    if (!cart) return;
    const cg = C.Cartographic.fromCartesian(cart);
    const lng = C.Math.toDegrees(cg.longitude), lat = C.Math.toDegrees(cg.latitude);
    const near = nearestOnRoute(route, lng, lat);
    if (near.d > 0.4) {
      showCard("Fuera de la ruta", [`A ${(near.d * 1000).toFixed(0)} m del km ${near.km.toFixed(2)}`], lat, lng);
      return;
    }
    const [rlng, rlat] = route.coords[near.i];
    const h = elevationAt(near.km);
    showCard(`km ${near.km.toFixed(2)}`, h === null ? [] : [`Altitud ${Math.round(h)} m`], rlat, rlng, headingAt(near.km));
  }, C.ScreenSpaceEventType.LEFT_CLICK);

  // ---------------------------------------------------------------- simulation
  const dots = viewer.scene.primitives.add(new C.PointPrimitiveCollection());
  const sim = { running: false, t: 0, n: 0, scale: 1, finish: null, delay: null, km: null, cost: null, costTotal: 0 };
  const GROUPS = [
    { upTo: 0.1, color: "#ffd166", name: "10 % más rápido" },
    { upTo: 0.5, color: "#ff8c42", name: "hasta la mediana" },
    { upTo: 0.9, color: "#ef476f", name: "hasta el 90 %" },
    { upTo: 1.01, color: "#b388ff", name: "último 10 %" },
  ];

  function mulberry32(seed) {
    return () => {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hhmmToSeconds(v, fallback) {
    const m = /^(\d{1,2}):(\d{2})/.exec(v || "");
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 : fallback;
  }
  function fmtClock(sec) {
    sec = ((Math.round(sec) % 86400) + 86400) % 86400;
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  // Effort along the course: each 1 % of climb costs ~3.3 % more time, each 1 % of
  // descent saves ~1.8 % (capped). Runners advance at a constant effort.
  function buildCost() {
    if (!route.profile) { sim.cost = null; sim.costTotal = route.length; return; }
    const { km, h } = route.profile;
    const cost = [0];
    for (let i = 1; i < km.length; i++) {
      const ds = km[i] - km[i - 1];
      const g = ds > 0 ? (h[i] - h[i - 1]) / (ds * 1000) : 0;
      const f = g > 0 ? 1 + 3.3 * g : Math.max(0.88, 1 + 1.8 * g);
      cost.push(cost[i - 1] + ds * f);
    }
    sim.cost = cost; sim.costTotal = cost[cost.length - 1];
  }
  function kmFromProgress(p) {
    if (!sim.cost) return p * route.length;
    const target = p * sim.costTotal, c = sim.cost, ks = route.profile.km;
    const i = Math.min(Math.max(upperIndex(c, target) - 1, 0), c.length - 2);
    const t = (target - c[i]) / (c[i + 1] - c[i] || 1);
    return ks[i] + (ks[i + 1] - ks[i]) * t;
  }

  function buildField() {
    const n = Math.max(100, Math.min(60000, Number($("sim-runners").value) || 10000));
    const shown = Math.min(n, MAX_DOTS);
    const median = hhmmToSeconds($("sim-median").value, 4.75 * 3600);
    const rand = mulberry32(42);
    const finish = new Float64Array(shown);
    for (let i = 0; i < shown; i++) {
      const z = Math.sqrt(-2 * Math.log(rand() || 1e-9)) * Math.cos(2 * Math.PI * rand());
      finish[i] = Math.min(8.5 * 3600, Math.max(2 * 3600 + 5 * 60, median * Math.exp(0.2 * z)));
    }
    finish.sort();
    sim.n = n; sim.scale = n / shown; sim.finish = finish;
    sim.delay = Float64Array.from(finish, (_, i) => (i / shown) * START_SPREAD_S); // fast runners at the front
    sim.km = new Float64Array(shown);
    dots.removeAll();
    for (let i = 0; i < shown; i++) {
      const q = i / shown;
      const color = C.Color.fromCssColorString(GROUPS.find((g) => q < g.upTo).color);
      dots.add({ position: positionAt(0), color, pixelSize: 5, show: false, disableDepthTestDistance: Number.POSITIVE_INFINITY });
    }
    buildCost();
  }

  const scratch = new C.Cartesian3();
  function updateDots() {
    const { finish, delay, km } = sim;
    for (let i = 0; i < finish.length; i++) {
      const elapsed = sim.t - delay[i];
      const dot = dots.get(i);
      if (elapsed <= 0 || elapsed >= finish[i]) {
        km[i] = elapsed <= 0 ? -1 : route.length + 1; // -1: waiting at the start, >length: finished
        dot.show = false;
        continue;
      }
      km[i] = kmFromProgress(elapsed / finish[i]);
      dot.position = positionAt(km[i], scratch);
      dot.show = true;
    }
  }

  let lastStats = 0;
  function updateStats(force) {
    const now = performance.now();
    if (!force && now - lastStats < 250) return;
    lastStats = now;
    const { km, scale } = sim;
    const binKm = 0.1, bins = new Float64Array(Math.ceil(route.length / binKm) + 1);
    let finished = 0, waiting = 0, running = 0, leader = -1, last = Infinity;
    for (let i = 0; i < km.length; i++) {
      if (km[i] < 0) { waiting++; continue; }
      if (km[i] > route.length) { finished++; continue; }
      running++;
      bins[Math.floor(km[i] / binKm)]++;
      if (km[i] > leader) leader = km[i];
      if (km[i] < last) last = km[i];
    }
    let peak = 0, peakKm = 0;
    bins.forEach((v, i) => { if (v > peak) { peak = v; peakKm = i * binKm; } });
    let busy = null;
    for (const w of route.water) {
      const count = bins[Math.floor(w.km / binKm)] || 0;
      if (!busy || count > busy.count) busy = { km: w.km, count };
    }
    const startSec = hhmmToSeconds($("sim-start").value, 4.5 * 3600);
    const fmt = (v) => Math.round(v * scale).toLocaleString("es");
    const rows = [
      ["Hora", fmtClock(startSec + sim.t)],
      ["Tiempo de carrera", fmtClock(sim.t)],
      ["En carrera", fmt(running)],
      ["Terminaron", fmt(finished)],
      ["Esperando salir", fmt(waiting)],
      ["Líder", leader >= 0 ? fmtKm(leader) : "—"],
      ["Último en carrera", running ? fmtKm(last) : "—"],
      ["Mayor densidad", running ? `${fmt(peak)} en 100 m (km ${peakKm.toFixed(1)})` : "—"],
      ["Puesto de agua más cargado", busy && busy.count ? `km ${busy.km}: ${fmt(busy.count)} corredores` : "—"],
    ];
    $("sim-stats").replaceChildren(
      ...rows.map(([k, v], i) => el("div", i >= 7 ? { class: "wide" } : {}, el("span", {}, `${k}: `), v)),
      el("div", { class: "wide small muted" }, `Cada punto representa ${scale.toFixed(scale < 10 ? 1 : 0)} corredores. Colores: ` +
        GROUPS.map((g) => g.name).join(" → ") + "."),
    );
    $("sim-clock").value = String(Math.round(sim.t));
    drawDensity(bins, peak);
  }

  function drawDensity(bins, peak) {
    const g = svg.querySelector("#density");
    if (!g || !prof) return;
    g.replaceChildren();
    if (!peak) return;
    const base = prof.H - prof.pad.b, top = prof.pad.t, binKm = 0.1;
    const w = Math.max(1, prof.x(binKm) - prof.x(0));
    bins.forEach((v, i) => {
      if (!v) return;
      const hgt = (v / peak) * (base - top) * 0.9;
      g.append(svgEl("rect", { x: prof.x(i * binKm), y: base - hgt, width: w, height: hgt, fill: "#b388ff55" }));
    });
  }

  function resetSim() {
    sim.running = false; sim.t = 0;
    $("btn-play").textContent = "▶ Iniciar";
    buildField(); updateDots(); updateStats(true);
  }

  $("btn-play").addEventListener("click", () => {
    if (!route) return;
    if (!sim.finish) buildField();
    sim.running = !sim.running;
    $("btn-play").textContent = sim.running ? "❚❚ Pausa" : "▶ Seguir";
  });
  $("btn-reset").addEventListener("click", () => { if (route) resetSim(); });
  for (const id of ["sim-runners", "sim-median"]) {
    $(id).addEventListener("change", () => { if (route) { const t = sim.t; buildField(); sim.t = t; updateDots(); updateStats(true); } });
  }
  $("sim-start").addEventListener("change", () => updateStats(true));
  $("sim-clock").addEventListener("input", (e) => {
    if (!route) return;
    sim.t = Number(e.target.value); updateDots(); updateStats(true);
  });
  $("sim-clock").max = String(SIM_MAX_S);
  document.addEventListener("keydown", (e) => {
    if (e.code === "Space" && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement.tagName)) {
      e.preventDefault(); $("btn-play").click();
    }
  });

  // ---------------------------------------------------------------- camera modes
  const cam = { mode: "none", km: 0 };
  function stopCamera() {
    if (cam.mode !== "none") viewer.camera.lookAtTransform(C.Matrix4.IDENTITY);
    cam.mode = "none";
    $("follow-select").value = "none";
    $("btn-fly").textContent = "Recorrido aéreo";
  }
  $("btn-overview").addEventListener("click", () => route && overview());
  $("btn-fly").addEventListener("click", () => {
    if (!route) return;
    if (cam.mode === "fly") { stopCamera(); return; }
    stopCamera();
    cam.mode = "fly"; cam.km = 0;
    $("btn-fly").textContent = "■ Detener recorrido";
  });
  $("follow-select").addEventListener("change", (e) => {
    if (!route) return;
    const v = e.target.value;
    stopCamera();
    if (v !== "none") { cam.mode = v; $("follow-select").value = v; }
  });

  function chase(km, range, pitchDeg) {
    viewer.camera.lookAt(positionAt(km), new C.HeadingPitchRange(headingAt(km), C.Math.toRadians(pitchDeg), range));
  }

  let lastFrame = performance.now();
  viewer.scene.preRender.addEventListener(() => {
    const now = performance.now();
    const dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    if (!route) return;
    if (sim.running && sim.finish) {
      sim.t = Math.min(SIM_MAX_S, sim.t + dt * Number($("sim-speed").value));
      if (sim.t >= SIM_MAX_S) { sim.running = false; $("btn-play").textContent = "▶ Seguir"; }
      updateDots();
      updateStats(false);
    }
    if (cam.mode === "fly") {
      cam.km += dt * (route.length / 150); // the whole course in ~2.5 minutes
      if (cam.km >= route.length) { overview(); return; }
      chase(cam.km, 320, -22);
    } else if ((cam.mode === "leader" || cam.mode === "last") && sim.km) {
      let best = -1, bestKm = cam.mode === "leader" ? -1 : Infinity;
      for (let i = 0; i < sim.km.length; i++) {
        const k = sim.km[i];
        if (k < 0 || k > route.length) continue;
        if (cam.mode === "leader" ? k > bestKm : k < bestKm) { bestKm = k; best = i; }
      }
      if (best >= 0) chase(bestKm, 260, -25);
    }
  });

  // ---------------------------------------------------------------- plan HUD
  // The plan text the agents returned (data/plan.md, saved by send_request.py
  // --save-geojson). Key numbers are read with simple patterns, so a value the
  // plan words differently just does not show up as a chip.
  let plan = null;
  const esc = (t) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const toNumber = (t) => Number(String(t).replace(/[.,](?=\d{3}\b)/g, "").replace(",", "."));

  function renderMarkdown(md) {
    const out = [];
    let list = false, table = false;
    const inline = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\*(.+?)\*/g, "<i>$1</i>").replace(/`(.+?)`/g, "<code>$1</code>");
    const close = () => { if (list) out.push("</ul>"); if (table) out.push("</table>"); list = table = false; };
    for (const raw of md.split(/\r?\n/)) {
      const line = raw.trim();
      let m;
      if (/^\|.*\|$/.test(line)) {
        if (/^\|[\s:|-]+\|$/.test(line)) continue;
        if (!table) { close(); out.push("<table>"); table = true; }
        out.push("<tr>" + line.slice(1, -1).split("|").map((c) => `<td>${inline(c.trim())}</td>`).join("") + "</tr>");
      } else if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) {
        close(); out.push(`<h${m[1].length + 1}>${inline(m[2])}</h${m[1].length + 1}>`);
      } else if ((m = /^[*-]\s+(.*)$/.exec(line))) {
        if (table) close();
        if (!list) { out.push("<ul>"); list = true; }
        out.push(`<li>${inline(m[1])}</li>`);
      } else if (/^-{3,}$/.test(line)) {
        close(); out.push("<hr>");
      } else if (line) {
        close(); out.push(`<p>${inline(line)}</p>`);
      } else close();
    }
    close();
    return out.join("");
  }

  function parsePlan(md) {
    const text = md.replace(/\*\*/g, "");
    const all = (re) => [...text.matchAll(re)];
    const last = (re) => { const a = all(re); return a.length ? a[a.length - 1] : null; };
    const info = {};
    let m;
    if ((m = last(/(\d{1,3}(?:[.,]\d+)?)\s*\/\s*100/g))) info.score = toNumber(m[1]);
    // Rounds table (| Evaluación 2 | 83.75 | …, | Inicial | 61.25 | …, | Revisión 1 | 23.00* | …): last round wins.
    if ((m = last(/^\|\s*(?:Evaluaci[oó]n|Revisi[oó]n|Ronda|Iteraci[oó]n|Inicial|Final)[^|\n]*\|\s*(\d{1,3}(?:\.\d+)?)\*?\s*\|/gim))) info.score = Number(m[1]);
    if ((m = last(/Estado:?\s*(No aprobado|Aprobado con condiciones|Aprobaci[oó]n condicionada|Condicionado|Aprobado|Reprobado|Listo)/gi))) info.status = m[1];
    if ((m = last(/Preparaci[oó]n:?\s*(\d{1,3})\s*%/gi)) || (m = last(/(\d{1,3})\s*%\s*de\s*preparaci[oó]n/gi))) info.readiness = Number(m[1]);
    const money = String.raw`((?:USD\s*)?\$?\s*\d(?:[\d.,]*\d)?\s*(?:millones|M|mil|k|K)?(?:\s*USD)?)`;
    if ((m = new RegExp(String.raw`Presupuesto[^\n$\d]{0,30}?` + money, "i").exec(text))) info.budget = m[1].trim();
    if ((m = new RegExp(String.raw`Ingresos[^\n$\d]{0,30}?` + money, "i").exec(text))) info.revenue = m[1].trim();
    if ((m = /([\d.,]{3,})\s*corredores/i.exec(text))) info.runners = toNumber(m[1]);
    if ((m = /([\d.,]+)\s*(?:polic[ií]as|agentes|oficiales)/i.exec(text))) info.agents = toNumber(m[1]);
    if ((m = /([\d.,]+)\s*voluntarios/i.exec(text))) info.volunteers = toNumber(m[1]);
    if ((m = /(\d{1,2}:\d{2})\s*(AM|a\.\s?m\.)?[^\n]{0,8}:?\s*Salida/i.exec(text)) ||
        (m = /(?:Inicio|Salida)[^\n]{0,25}?(\d{1,2}:\d{2})/i.exec(text))) info.start = m[1].padStart(5, "0");
    if ((m = /(?:cruces|controles|agentes|polic)[^\n.]{0,80}?cada\s+(\d+(?:[.,]\d+)?)\s*km/i.exec(text))) info.controlEveryKm = toNumber(m[1]);
    if ((m = /Salida\s*\/\s*Meta[^\n]{0,40}?(?:en (?:la |el )?)([A-ZÁÉÍÓÚ][^\n.,(]{3,60})/.exec(text))) info.startPlace = m[1].trim();
    return info;
  }

  function renderHud() {
    if (!plan) { $("hud").hidden = true; return; }
    const i = plan.info;
    const chips = [];
    const chip = (value, label, cls = "") => chips.push(el("div", { class: `chip ${cls}` }, el("b", {}, value), el("span", {}, label)));
    if (i.score !== undefined) chip(`${i.score}/100`, "puntaje del Evaluator", i.score >= 75 ? "ok" : i.score >= 60 ? "warn" : "bad");
    if (i.status) chip(i.status, "estado", /^no|repro/i.test(i.status) ? "bad" : /condici/i.test(i.status) ? "warn" : "ok");
    if (i.readiness !== undefined) chip(`${i.readiness} %`, "preparación (Simulator)", i.readiness >= 90 ? "ok" : "warn");
    if (i.budget) chip(i.budget, "presupuesto");
    if (i.revenue) chip(i.revenue, "ingresos proyectados");
    if (i.runners) chip(i.runners.toLocaleString("es"), "corredores");
    if (i.agents) chip(i.agents.toLocaleString("es"), "agentes de seguridad");
    if (i.volunteers) chip(i.volunteers.toLocaleString("es"), "voluntarios");
    if (i.start) chip(i.start, "salida");
    if (i.controlEveryKm) chip(`cada ${i.controlEveryKm} km`, "controles de tráfico");
    $("hud-chips").replaceChildren(...chips);
    $("hud-plan").innerHTML = renderMarkdown(plan.text);
    $("hud").hidden = false;
  }
  $("hud-toggle").addEventListener("click", () => {
    const panel = $("hud-plan");
    panel.hidden = !panel.hidden;
    $("hud-toggle").textContent = panel.hidden ? "Ver plan completo" : "Ocultar plan";
  });

  // Plan data that also goes on the map / into the simulation.
  function applyPlanToRoute() {
    if (!plan || !route) return;
    const i = plan.info;
    if (i.runners) $("sim-runners").value = String(Math.min(60000, i.runners));
    if (i.start) $("sim-start").value = i.start;
    if (i.controlEveryKm > 0) {
      for (let km = i.controlEveryKm; km < route.length - 0.3; km += i.controlEveryKm) {
        const [lng, lat] = lngLatAt(km);
        addMarker({ lng, lat }, C.Color.fromCssColorString("#b388ff"), `Control de tráfico km ${km}`, 8, 6000,
          { lng, lat, km, title: `Control de tráfico y agentes · km ${km}`, source: "Plan del agente (cruces vigilados)" });
      }
    }
    resetSim();
  }

  function setPlan(text, label) {
    plan = { text, label, info: parsePlan(text) };
    renderHud();
    if (route) { drawRoute(); applyPlanToRoute(); }
  }

  async function loadPlan() {
    // The sample plan only goes with the sample route (the published demo).
    // Each route keeps its own plan: data/route.geojson ↔ data/plan.md, a
    // published city ↔ its .md, the sample ↔ sample-plan.md.
    const entry = published.find((c) => c.route === currentRouteUrl);
    const own = currentRouteUrl === "data/route.geojson" ? "data/plan.md"
      : currentRouteUrl === "data/sample-san-salvador.geojson" ? "data/sample-plan.md"
      : entry ? entry.plan : null;
    const urls = params.get("plan") ? [params.get("plan")] : own ? [own] : [];
    for (const url of urls) {
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) continue;
        const text = await res.text();
        if (url === "data/plan.md") seen.plan = text;
        setPlan(text, url);
        return;
      } catch (err) {
        console.warn("No plan:", err);
      }
    }
  }

  // ---------------------------------------------------------------- loading
  async function setRoute(geojson, label) {
    route = buildRoute(geojson);
    heightOffset = 0;
    rebuildVertexPositions();
    drawRoute();
    renderSidebar(label);
    drawProfile();
    resetSim();
    applyPlanToRoute();
    overview(0);
    card.hidden = true;
    await calibrateHeights();
  }

  async function loadInitial() {
    const fromParam = params.get("route");
    // Live file from send_request.py, else the latest published city, else the sample.
    const latest = !fromParam && published.length ? published[published.length - 1] : null;
    const candidates = fromParam ? [fromParam]
      : ["data/route.geojson", ...(latest ? [latest.route] : []), "data/sample-san-salvador.geojson"];
    for (const url of candidates) {
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) continue;
        const text = await res.text();
        if (url === "data/route.geojson") seen.route = text;
        await setRoute(JSON.parse(text), url);
        currentRouteUrl = url;
        $("city-select").value = url;
        return;
      } catch (err) {
        console.warn(`Could not load ${url}:`, err);
      }
    }
    $("route-subtitle").textContent = location.protocol === "file:"
      ? "Abre el visor con un servidor local: python -m http.server 8000 --directory viewer"
      : "No se encontró ninguna ruta. Suelta un GeoJSON aquí o genera data/route.geojson.";
  }

  async function loadFile(file) {
    if (/\.(md|txt)$/i.test(file.name)) { setPlan(await file.text(), file.name); return; }
    try {
      await setRoute(JSON.parse(await file.text()), file.name);
    } catch (err) {
      $("route-subtitle").textContent = `No se pudo leer ${file.name}: ${err.message || err}`;
    }
  }
  $("file-input").addEventListener("change", (e) => { if (e.target.files[0]) loadFile(e.target.files[0]); });
  const dropHint = $("drop-hint");
  document.addEventListener("dragover", (e) => { e.preventDefault(); dropHint.hidden = false; });
  document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) dropHint.hidden = true; });
  document.addEventListener("drop", (e) => {
    e.preventDefault(); dropHint.hidden = true;
    if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
  });

  // ---------------------------------------------------------------- live reload
  // send_request.py --save-geojson rewrites data/route.geojson and data/plan.md
  // when the agents finish. Check every few seconds and redraw when they change,
  // so a new request (another city) shows up by itself.
  const seen = { route: null, plan: null };
  // seen.* holds the text already shown from data/route.geojson and data/plan.md
  // (loadInitial / loadPlan fill it in), so only a real change redraws.
  async function fetchIfChanged(url, key) {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) return null;
      const text = await res.text();
      if (text === seen[key]) return null;
      seen[key] = text;
      return text;
    } catch { return null; }
  }
  async function poll() {
    if (params.get("route")) return; // a fixed route (published city or ?route=) does not follow the live files
    const r = await fetchIfChanged("data/route.geojson", "route");
    if (r) {
      // A new route: drop a plan that belongs to another route until its own plan.md arrives.
      if (plan && plan.label !== "data/plan.md") { plan = null; renderHud(); }
      try {
        await setRoute(JSON.parse(r), "data/route.geojson (actualizado)");
        currentRouteUrl = "data/route.geojson";
        $("city-select").value = currentRouteUrl;
      } catch (err) { console.warn(err); }
    }
    if (currentRouteUrl !== "data/route.geojson") return; // plan.md goes with the live route only
    const p = await fetchIfChanged("data/plan.md", "plan");
    if (p) setPlan(p, "data/plan.md");
  }

  // ---------------------------------------------------------------- tokens
  $("tok-ion").value = cfg.cesiumIonToken || "";
  $("tok-google").value = cfg.googleMapsApiKey || "";
  $("tok-save").addEventListener("click", () => {
    localStorage.setItem(TOKENS_KEY, JSON.stringify({
      cesiumIonToken: $("tok-ion").value.trim(), googleMapsApiKey: $("tok-google").value.trim(),
    }));
    params.delete("scene");
    location.search = params.toString();
  });
  $("tok-clear").addEventListener("click", () => {
    localStorage.removeItem(TOKENS_KEY);
    params.delete("scene");
    location.search = params.toString();
  });

  // ---------------------------------------------------------------- published cities
  // scripts/publish_route.py copies a generated route + plan into
  // data/published/ and lists it in index.json; once pushed, GitHub Pages
  // serves them, so the public viewer can show every city that was planned.
  let published = [];
  let currentRouteUrl = null;
  async function loadPublished() {
    try {
      const res = await fetch("data/published/index.json", { cache: "no-store" });
      if (res.ok) published = (await res.json()).cities || [];
    } catch { /* no published cities */ }
    const options = [
      ["data/route.geojson", "Última ruta generada (en vivo)"],
      ...published.map((c) => [c.route, c.title]),
      ["data/sample-san-salvador.geojson", "San Salvador (ejemplo)"],
    ];
    $("city-select").replaceChildren(...options.map(([value, text]) => el("option", { value }, text)));
  }
  $("city-select").addEventListener("change", (e) => {
    const url = e.target.value;
    params.delete("plan");
    if (url === "data/route.geojson") params.delete("route"); else params.set("route", url);
    const entry = published.find((c) => c.route === url);
    if (entry && entry.plan) params.set("plan", entry.plan);
    if (url === "data/sample-san-salvador.geojson") params.set("plan", "data/sample-plan.md");
    location.search = params.toString();
  });

  // ---------------------------------------------------------------- ask the Planner
  // With scripts/viewer_server.py (local / Cloud Shell) the page can send the
  // request itself, like send_request.py --save-geojson. On GitHub Pages there
  // is no api/status, so the box stays hidden.
  let apiJobState = null;
  async function apiStatus() {
    try {
      const res = await fetch("api/status", { cache: "no-store" });
      if (!res.ok) return null;
      const s = await res.json();
      return s && s.available ? s : null;
    } catch { return null; }
  }
  const cityName = () => (route ? route.name.replace(/\s*Marathon route$/i, "").split(",")[0].trim() : "");
  function showApi(s) {
    const job = s.job, status = $("ask-status");
    $("ask-send").disabled = job.state === "running";
    $("ask-send").textContent = job.state === "running" ? "Trabajando…" : "Enviar al Planner";
    if (job.state === "running") {
      status.textContent = `El Planner está trabajando… ${job.elapsed_s || 0} s (tarda 1–3 min: diseña, evalúa y simula).`;
    } else if (job.state === "done") {
      status.textContent = `✔ Listo en ${job.elapsed_s} s. ${job.message} El visor ya muestra la nueva ruta.`;
    } else if (job.state === "error") {
      status.textContent = `✗ ${job.message}`;
    } else {
      status.textContent = "Escribe ciudad, corredores, presupuesto y lugares. Al terminar, el visor cambia solo a la nueva ruta.";
    }
    // Finished while a fixed (published / sample) route is on screen: switch to the live one.
    if (apiJobState === "running" && job.state === "done" && params.get("route")) {
      params.delete("route"); params.delete("plan");
      location.search = params.toString();
    }
    apiJobState = job.state;

    const pub = s.publish;
    $("publish-box").hidden = currentRouteUrl !== "data/route.geojson";
    if (!$("publish-city").value) $("publish-city").value = cityName();
    $("publish-btn").disabled = pub.state === "running";
    let out = "";
    if (pub.state === "running") out = `Publicando ${pub.city}…`;
    else if (pub.state === "done") out = `✔ ${pub.city} publicada. En 1–2 min sale en GitHub Pages.\n${pub.output || ""}`;
    else if (pub.state === "error") {
      out = `✗ No se pudo publicar.\n${pub.output || ""}`;
      if (/Author identity|user\.email/i.test(pub.output || "")) out += "\n→ En la terminal: git config --global user.name \"Tu nombre\" y git config --global user.email \"tu@correo\".";
      if (/Username|Authentication|could not read|403/i.test(pub.output || "")) out += "\n→ Git no tiene credenciales: corre una vez scripts/publish_route.py \"Ciudad\" --push en la terminal y entra con tu token de GitHub.";
    }
    $("publish-out").textContent = out;
  }
  async function apiTick() {
    const s = await apiStatus();
    if (s) showApi(s);
  }
  $("ask-send").addEventListener("click", async () => {
    const prompt = $("ask-prompt").value.trim();
    if (!prompt) { $("ask-status").textContent = "Escribe primero el pedido."; $("ask-prompt").focus(); return; }
    try {
      const res = await fetch("api/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt }) });
      const body = await res.json();
      if (!res.ok) { $("ask-status").textContent = `✗ ${body.error}`; return; }
      $("publish-city").value = "";
      showApi(body);
    } catch (err) {
      $("ask-status").textContent = `✗ No se pudo enviar: ${err.message || err}`;
    }
  });
  $("publish-btn").addEventListener("click", async () => {
    const city = $("publish-city").value.trim() || cityName();
    const res = await fetch("api/publish", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ city }) });
    const body = await res.json();
    $("publish-out").textContent = res.ok ? `Publicando ${city}…` : `✗ ${body.error}`;
  });
  async function setupAsk() {
    const s = await apiStatus();
    $("ask").hidden = false;
    if (!s) {
      // Public / static copy (GitHub Pages): it cannot run anything, say where requests are made.
      for (const id of ["ask-prompt", "ask-send", "publish-box"]) $(id).hidden = true;
      $("ask-send").parentElement.hidden = true;
      $("ask-status").textContent = "Esta copia es solo para ver las ciudades publicadas. Los planes se piden " +
        "desde el visor de Cloud Shell (scripts/viewer_server.py → Web Preview, puerto 8080) y se suben con «Publicar».";
      return;
    }
    showApi(s);
    setInterval(apiTick, 3000);
  }

  // ---------------------------------------------------------------- go
  setupScene();
  setupAsk();
  loadPublished().then(loadInitial).then(loadPlan).then(() => setInterval(poll, 3000));
  window.maratonViewer = { viewer, get route() { return route; }, sim }; // handy in the console
})();

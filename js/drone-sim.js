/**
 * Agricultural Drone Spraying Simulation & GeoJSON Boundary Overlay
 * Loads Boundary.geojson & Empty_Patch.geojson, plans boustrophedon spray paths,
 * animates a 3D agri-drone with spinning rotors, volumetric spray mist particles,
 * live terrain-following coverage swath ribbon, and automatic Empty_Patch shutoff.
 */
window.TeaDroneSim = (() => {
  let boundaryGeo = null;
  let emptyPatchGeo = null;
  let origin = null;

  // Local metric polygon rings [x, z_north] (where x = East m, y_2d = North m = -threeZ)
  let boundaryRings = [];
  let emptyRings = [];
  let boundaryAreaM2 = 0;
  let emptyAreaM2 = 0;

  // 3D Scene objects
  let rootGroup = null;
  let overlayGroup = null;
  let droneSimGroup = null;
  let pathLine = null;
  let droneGroup = null;
  let rotors = [];
  let beaconMat = null;
  let sprayCones = [];
  let particleSystem = null;
  let particleData = [];
  let swathMesh = null;
  let swathPosAttr = null;
  let swathVertexCount = 0;
  const MAX_SWATH_QUADS = 5000;

  // Simulation state
  let isPlaying = false;
  let followDrone = false;
  let showBoundary = true;
  let showDroneGrid = true;
  let autoClearTrees = true;
  let treesVisible = true;
  let maxTreeHag = 0;
  let maxTeaHag = 0;
  let cloudCtxRef = null;
  let swathWidth = 5.0;
  let altitudeAGL = 4.0;
  let headingDeg = 12;
  let speedMult = 1.5;

  let segments = []; // { x0, y0, x1, y1, len, spray }
  let totalSprayLen = 0;
  let totalPathLen = 0;
  let segIdx = 0;
  let segDist = 0;
  let coveredSprayLen = 0;
  let lastSwathPt = null;
  let currentDroneState = { x: 0, y: 0, z: 0, yaw: 0, spraying: false, overEmpty: false };
  let orthoTrailCoords = [];
  let lastOrthoSync = 0;

  // --- GeoJSON & Polygon Geometry Helpers ---
  function lonLatToLocal(lon, lat) {
    if (!origin) return [0, 0];
    return [
      (lon - origin.center_x) * origin.m_per_x,
      (lat - origin.center_y) * origin.m_per_y,
    ];
  }

  function localToLonLat(lx, ly) {
    if (!origin) return [0, 0];
    return [
      origin.center_x + lx / origin.m_per_x,
      origin.center_y + ly / origin.m_per_y,
    ];
  }

  function extractRings(geojson) {
    const rings = [];
    if (!geojson?.features) return rings;
    for (const f of geojson.features) {
      const g = f.geometry;
      if (!g) continue;
      if (g.type === 'Polygon' && g.coordinates?.[0]) {
        rings.push(g.coordinates[0].map(([lon, lat]) => lonLatToLocal(lon, lat)));
      } else if (g.type === 'MultiPolygon') {
        for (const poly of g.coordinates) {
          if (poly?.[0]) rings.push(poly[0].map(([lon, lat]) => lonLatToLocal(lon, lat)));
        }
      }
    }
    return rings;
  }

  function polygonArea(ring) {
    let area = 0;
    for (let i = 0, n = ring.length; i < n; i++) {
      const [x0, y0] = ring[i];
      const [x1, y1] = ring[(i + 1) % n];
      area += x0 * y1 - x1 * y0;
    }
    return Math.abs(area) * 0.5;
  }

  function pointInRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function isInsideBoundary(x, y) {
    return boundaryRings.some((r) => pointInRing(x, y, r));
  }

  function isInsideEmptyPatch(x, y) {
    return emptyRings.some((r) => pointInRing(x, y, r));
  }

  function scanlineIntervals(rotRings, v) {
    const hits = [];
    for (const r of rotRings) {
      for (let i = 0; i < r.length - 1; i++) {
        const [u1, v1] = r[i];
        const [u2, v2] = r[i + 1];
        if ((v1 <= v && v2 > v) || (v2 <= v && v1 > v)) {
          const t = (v - v1) / (v2 - v1);
          hits.push(u1 + t * (u2 - u1));
        }
      }
    }
    hits.sort((a, b) => a - b);
    const out = [];
    for (let k = 0; k + 1 < hits.length; k += 2) {
      if (hits[k + 1] > hits[k]) out.push([hits[k], hits[k + 1]]);
    }
    return out;
  }

  function subtractIntervals(bases, excludes) {
    let cur = bases;
    for (const [ex0, ex1] of excludes) {
      const next = [];
      for (const [a, b] of cur) {
        if (ex1 <= a || ex0 >= b) {
          next.push([a, b]);
        } else {
          if (ex0 > a) next.push([a, ex0]);
          if (ex1 < b) next.push([ex1, b]);
        }
      }
      cur = next;
    }
    return cur;
  }

  function generateSprayPath() {
    segments = [];
    totalPathLen = 0;
    totalSprayLen = 0;
    if (!boundaryRings.length) return;

    const rad = (headingDeg * Math.PI) / 180.0;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);

    // Rotate boundary & empty patch into sweep frame (u along swath, v across swaths)
    const rotBoundary = boundaryRings.map((ring) =>
      ring.map(([x, y]) => [x * cosA + y * sinA, -x * sinA + y * cosA])
    );
    const rotEmpty = emptyRings.map((ring) =>
      ring.map(([x, y]) => [x * cosA + y * sinA, -x * sinA + y * cosA])
    );

    let minV = Infinity, maxV = -Infinity;
    for (const r of rotBoundary) {
      for (const [, v] of r) {
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }

    const toWorld = (u, v) => [u * cosA - v * sinA, u * sinA + v * cosA];
    const passes = [];
    for (let v = minV + swathWidth * 0.5; v <= maxV - swathWidth * 0.25; v += swathWidth) {
      const bInts = scanlineIntervals(rotBoundary, v);
      const eInts = scanlineIntervals(rotEmpty, v).map(([a, b]) => [a - 0.4, b + 0.4]);
      const validInts = subtractIntervals(bInts, eInts);
      for (const [uStart, uEnd] of validInts) {
        if (uEnd - uStart < 2.0) continue;
        passes.push({
          v,
          a: toWorld(uStart, v),
          b: toWorld(uEnd, v),
        });
      }
    }

    if (!passes.length) return;

    // Greedy nearest-endpoint scheduling keeps passes inside one tea lobe before hopping to the next
    const remaining = passes.map((p, idx) => ({ ...p, idx }));
    const ordered = [];
    let first = remaining.shift();
    ordered.push({ start: first.a, end: first.b });
    let curPt = first.b;

    while (remaining.length) {
      let bestI = 0;
      let bestDist = Infinity;
      let bestFlip = false;
      for (let i = 0; i < remaining.length; i++) {
        const p = remaining[i];
        const da = Math.hypot(p.a[0] - curPt[0], p.a[1] - curPt[1]);
        const db = Math.hypot(p.b[0] - curPt[0], p.b[1] - curPt[1]);
        if (da < bestDist) { bestDist = da; bestI = i; bestFlip = false; }
        if (db < bestDist) { bestDist = db; bestI = i; bestFlip = true; }
      }
      const chosen = remaining.splice(bestI, 1)[0];
      const start = bestFlip ? chosen.b : chosen.a;
      const end = bestFlip ? chosen.a : chosen.b;
      ordered.push({ start, end });
      curPt = end;
    }

    // Build continuous flight segments: turn/transit hops have spray=false, tea passes have spray=true
    const rawSegs = [];
    for (let i = 0; i < ordered.length; i++) {
      if (i > 0) {
        rawSegs.push({ p0: ordered[i - 1].end, p1: ordered[i].start, isTurn: true });
      }
      rawSegs.push({ p0: ordered[i].start, p1: ordered[i].end, isTurn: false });
    }

    for (const rs of rawSegs) {
      const [x0, y0] = rs.p0;
      const [x1, y1] = rs.p1;
      const dx = x1 - x0, dy = y1 - y0;
      const fullLen = Math.hypot(dx, dy);
      if (fullLen < 0.2) continue;

      const subSteps = Math.max(1, Math.ceil(fullLen / 1.8));
      for (let s = 0; s < subSteps; s++) {
        const t0 = s / subSteps, t1 = (s + 1) / subSteps;
        const sx0 = x0 + dx * t0, sy0 = y0 + dy * t0;
        const sx1 = x0 + dx * t1, sy1 = y0 + dy * t1;
        const mx = 0.5 * (sx0 + sx1), my = 0.5 * (sy0 + sy1);
        const segLen = Math.hypot(sx1 - sx0, sy1 - sy0);
        const insideB = isInsideBoundary(mx, my);
        const overEmpty = isInsideEmptyPatch(mx, my);
        const spray = !rs.isTurn && insideB && !overEmpty;
        segments.push({ x0: sx0, y0: sy0, x1: sx1, y1: sy1, len: segLen, spray, overEmpty, isTurn: rs.isTurn });
        totalPathLen += segLen;
        if (spray) totalSprayLen += segLen;
      }
    }
  }

  // --- 3D Mesh Builders ---
  function createDropletTexture() {
    const c = document.createElement('canvas');
    c.width = 32; c.height = 32;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(16, 16, 1, 16, 16, 15);
    g.addColorStop(0, 'rgba(125, 249, 255, 1.0)');
    g.addColorStop(0.45, 'rgba(52, 211, 153, 0.7)');
    g.addColorStop(1, 'rgba(16, 185, 129, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 32, 32);
    return new THREE.CanvasTexture(c);
  }

  function buildBoundaryOverlays(sampleWorldY) {
    if (overlayGroup) {
      rootGroup.remove(overlayGroup);
      overlayGroup.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    }
    overlayGroup = new THREE.Group();
    overlayGroup.visible = showBoundary;
    rootGroup.add(overlayGroup);

    // 1. Tea Garden Boundary: Perimeter Line + Translucent Vertical Curtain + Corner Beacons
    for (const ring of boundaryRings) {
      const pts = [];
      const wallVerts = [];
      const wallIndices = [];
      const resampled = [];
      for (let i = 0; i < ring.length - 1; i++) {
        const [x0, y0] = ring[i], [x1, y1] = ring[i + 1];
        const segL = Math.hypot(x1 - x0, y1 - y0);
        const nSub = Math.max(1, Math.ceil(segL / 4.0));
        for (let s = 0; s < nSub; s++) {
          const t = s / nSub;
          resampled.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]);
        }
      }
      if (resampled.length) resampled.push(resampled[0]);

      let rawBaseYs = resampled.map(([lx, ly]) => sampleWorldY(lx, -ly).groundY + 0.15);
      for (let pass = 0; pass < 4; pass++) {
        const nextYs = new Array(rawBaseYs.length);
        const m = rawBaseYs.length;
        for (let i = 0; i < m; i++) {
          let sum = 0, wSum = 0;
          for (let k = -2; k <= 2; k++) {
            const j = (i + k + m) % m;
            const w = 3 - Math.abs(k);
            sum += rawBaseYs[j] * w;
            wSum += w;
          }
          nextYs[i] = sum / wSum;
        }
        rawBaseYs = nextYs;
      }

      resampled.forEach(([lx, ly], idx) => {
        const wz = -ly;
        const baseY = rawBaseYs[idx];
        pts.push(new THREE.Vector3(lx, baseY + 1.4, wz));
        wallVerts.push(lx, baseY, wz, lx, baseY + 1.4, wz);
        if (idx > 0) {
          const b = (idx - 1) * 2;
          wallIndices.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
        }
      });

      const lineGeom = new THREE.BufferGeometry().setFromPoints(pts);
      overlayGroup.add(new THREE.Line(
        lineGeom,
        new THREE.LineBasicMaterial({ color: 0x22d3ee, linewidth: 2 })
      ));

      const wallGeom = new THREE.BufferGeometry();
      wallGeom.setAttribute('position', new THREE.Float32BufferAttribute(wallVerts, 3));
      wallGeom.setIndex(wallIndices);
      overlayGroup.add(new THREE.Mesh(
        wallGeom,
        new THREE.MeshBasicMaterial({
          color: 0x06b6d4, transparent: true, opacity: 0.22,
          side: THREE.DoubleSide, depthWrite: false,
        })
      ));

      // Corner beacon posts
      for (let i = 0; i < ring.length - 1; i++) {
        const [lx, ly] = ring[i];
        const wz = -ly;
        const { groundY } = sampleWorldY(lx, wz);
        const baseY = groundY + 0.15;
        const post = new THREE.Mesh(
          new THREE.CylinderGeometry(0.18, 0.18, 2.2, 8),
          new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
        );
        post.position.set(lx, baseY + 1.1, wz);
        overlayGroup.add(post);
      }
    }

    // 2. Empty Patch (No-Spray / Exclusion Zone): Amber-Red Perimeter + Translucent Hazard Fill
    for (const ring of emptyRings) {
      const pts = [];
      const shapePts = [];
      for (let i = 0; i < ring.length; i++) {
        const [lx, ly] = ring[i];
        const wz = -ly;
        const { groundY } = sampleWorldY(lx, wz);
        pts.push(new THREE.Vector3(lx, groundY + 0.55, wz));
        if (i < ring.length - 1) shapePts.push(new THREE.Vector2(lx, wz));
      }
      overlayGroup.add(new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color: 0xf59e0b })
      ));

      if (shapePts.length >= 3) {
        const tris = THREE.ShapeUtils.triangulateShape(shapePts, []);
        const fillVerts = [];
        for (const p2 of shapePts) {
          const { groundY } = sampleWorldY(p2.x, p2.y);
          fillVerts.push(p2.x, groundY + 0.35, p2.y);
        }
        const idxArr = [];
        for (const [a, b, c] of tris) idxArr.push(a, b, c);
        const fg = new THREE.BufferGeometry();
        fg.setAttribute('position', new THREE.Float32BufferAttribute(fillVerts, 3));
        fg.setIndex(idxArr);
        overlayGroup.add(new THREE.Mesh(
          fg,
          new THREE.MeshBasicMaterial({
            color: 0xf59e0b, transparent: true, opacity: 0.24,
            side: THREE.DoubleSide, depthWrite: false,
          })
        ));
      }
    }
  }

  function getFlightY(lx, wz, sampleWorldY) {
    const { groundY, canopyY, fullCanopyY } = sampleWorldY(lx, wz);
    const teaBaseY = canopyY + altitudeAGL;
    if (treesVisible && autoClearTrees && fullCanopyY !== undefined) {
      return {
        flightY: Math.max(teaBaseY, fullCanopyY + 2.2),
        groundY,
        canopyY,
        hagActual: Math.max(teaBaseY, fullCanopyY + 2.2) - groundY,
      };
    }
    return { flightY: teaBaseY, groundY, canopyY, hagActual: teaBaseY - groundY };
  }

  function updateClearanceHint() {
    const el = document.getElementById('sim-clearance-hint');
    if (!el) return;
    if (treesVisible && maxTreeHag > 2.5) {
      const safeAlt = (maxTreeHag + 2.2).toFixed(1);
      el.innerHTML = `<i class="fa-solid fa-tree text-teal-400 mr-1"></i>Shade trees up to <b>${maxTreeHag.toFixed(1)} m</b> • Safe Alt ≥ <b>${safeAlt} m</b>`;
      el.className = 'text-[10px] text-teal-200 bg-teal-500/10 border border-teal-500/25 rounded-lg px-2 py-1';
    } else {
      const teaH = maxTeaHag > 0.2 ? maxTeaHag.toFixed(1) : '1.2';
      el.innerHTML = `<i class="fa-solid fa-seedling text-emerald-400 mr-1"></i>Low-tree / tea (${teaH} m) • Optimal Spray <b>2.5–4.5 m</b>`;
      el.className = 'text-[10px] text-emerald-200 bg-emerald-500/10 border border-emerald-500/25 rounded-lg px-2 py-1';
    }
  }

  function solvePlaneLS(ptsXZ, ys, mask) {
    let sxx = 0, sxz = 0, sx = 0, szz = 0, sz = 0, n = 0;
    let syx = 0, syz = 0, sy = 0;
    for (let i = 0; i < ptsXZ.length; i++) {
      if (mask && !mask[i]) continue;
      const x = ptsXZ[i][0], z = ptsXZ[i][1], y = ys[i];
      sxx += x * x; sxz += x * z; sx += x;
      szz += z * z; sz += z; n++;
      syx += y * x; syz += y * z; sy += y;
    }
    if (n < 3) {
      const avg = ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : 0;
      return { c0: avg, c1: 0, c2: 0 };
    }
    // Solve 3x3 symmetric system [n, sx, sz; sx, sxx, sxz; sz, sxz, szz] * [c0, c1, c2] = [sy, syx, syz]
    const A = [
      [n, sx, sz, sy],
      [sx, sxx, sxz, syx],
      [sz, sxz, szz, syz],
    ];
    for (let col = 0; col < 3; col++) {
      let piv = col;
      for (let r = col + 1; r < 3; r++) {
        if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
      }
      if (piv !== col) [A[col], A[piv]] = [A[piv], A[col]];
      const diag = A[col][col];
      if (Math.abs(diag) < 1e-9) {
        const avg = sy / n;
        return { c0: avg, c1: 0, c2: 0 };
      }
      for (let r = col + 1; r < 3; r++) {
        const f = A[r][col] / diag;
        for (let k = col; k < 4; k++) A[r][k] -= f * A[col][k];
      }
    }
    const c2 = A[2][3] / A[2][2];
    const c1 = (A[1][3] - A[1][2] * c2) / A[1][1];
    const c0 = (A[0][3] - A[0][1] * c1 - A[0][2] * c2) / A[0][0];
    return { c0, c1, c2 };
  }

  function fitRobustPlane(ptsXZ, ys) {
    let plane = solvePlaneLS(ptsXZ, ys, null);
    for (let iter = 0; iter < 2; iter++) {
      const residuals = ptsXZ.map(([x, z], i) => Math.abs(ys[i] - (plane.c0 + plane.c1 * x + plane.c2 * z)));
      const sorted = residuals.slice().sort((a, b) => a - b);
      const thresh = Math.max(0.8, sorted[Math.floor(sorted.length * 0.78)] || 1.5);
      const mask = residuals.map((r) => r <= thresh);
      plane = solvePlaneLS(ptsXZ, ys, mask);
    }
    return plane;
  }

  function rebuildFlightPathVisual(sampleWorldY) {
    if (pathLine) {
      droneSimGroup.remove(pathLine);
      pathLine.geometry?.dispose();
      pathLine.material?.dispose();
    }
    if (!segments.length) return;

    const rawY = [];
    const ptsXZ = [];
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      if (i === 0) {
        rawY.push(getFlightY(s.x0, -s.y0, sampleWorldY).flightY);
        ptsXZ.push([s.x0, -s.y0]);
      }
      rawY.push(getFlightY(s.x1, -s.y1, sampleWorldY).flightY);
      ptsXZ.push([s.x1, -s.y1]);
    }

    const plane = fitRobustPlane(ptsXZ, rawY);
    const usePlanar = !treesVisible || !autoClearTrees || altitudeAGL >= maxTreeHag + 1.5;

    let ys;
    if (usePlanar) {
      // Strictly planar flight grid matched to the garden's robust terrain plane (eliminates edge spikes)
      ys = ptsXZ.map(([x, z]) => plane.c0 + plane.c1 * x + plane.c2 * z);
    } else {
      const maxDev = Math.max(2.5, maxTreeHag + 2.5 - altitudeAGL);
      ys = rawY.map((y, i) => {
        const py = plane.c0 + plane.c1 * ptsXZ[i][0] + plane.c2 * ptsXZ[i][1];
        return Math.min(Math.max(y, py - 1.5), py + maxDev);
      });
      for (let pass = 0; pass < 5; pass++) {
        const next = new Array(ys.length);
        for (let i = 0; i < ys.length; i++) {
          let sum = 0, wSum = 0;
          for (let k = -3; k <= 3; k++) {
            const j = Math.min(ys.length - 1, Math.max(0, i + k));
            const w = 4 - Math.abs(k);
            sum += ys[j] * w;
            wSum += w;
          }
          next[i] = sum / wSum;
        }
        ys = next;
      }
    }

    const sprayLinePts = [];
    for (let i = 0; i < segments.length; i++) {
      segments[i].fy0 = ys[i];
      segments[i].fy1 = ys[i + 1];
      if (segments[i].spray) {
        sprayLinePts.push(
          new THREE.Vector3(segments[i].x0, ys[i], -segments[i].y0),
          new THREE.Vector3(segments[i].x1, ys[i + 1], -segments[i].y1)
        );
      }
    }

    pathLine = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(sprayLinePts),
      new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.55 })
    );
    droneSimGroup.add(pathLine);
  }

  function buildDroneMesh() {
    droneGroup = new THREE.Group();
    rotors = [];
    sprayCones = [];

    const darkFrameMat = new THREE.MeshBasicMaterial({ color: 0x1e293b });
    const accentMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    const tankMat = new THREE.MeshBasicMaterial({ color: 0x06b6d4, transparent: true, opacity: 0.78 });

    // Central fuselage + under-slung chemical tank + landing skids
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.35, 1.4), darkFrameMat);
    droneGroup.add(body);

    const tank = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.36, 0.5, 14), tankMat);
    tank.position.set(0, -0.35, 0);
    droneGroup.add(tank);

    beaconMat = new THREE.MeshBasicMaterial({ color: 0x22c55e });
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.22, 12, 12), beaconMat);
    beacon.position.set(0, 0.3, 0.4);
    droneGroup.add(beacon);

    // 4 Quad arms + spinning rotors
    const armDirs = [
      [1, 1], [-1, 1], [1, -1], [-1, -1],
    ];
    for (const [sx, sz] of armDirs) {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.10, 1.75), darkFrameMat);
      arm.position.set(sx * 0.62, 0.05, sz * 0.62);
      arm.rotation.y = Math.atan2(sx, sz);
      droneGroup.add(arm);

      const motor = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.18, 10), accentMat);
      motor.position.set(sx * 1.18, 0.12, sz * 1.18);
      droneGroup.add(motor);

      const rotorPivot = new THREE.Group();
      rotorPivot.position.set(sx * 1.18, 0.24, sz * 1.18);
      const blade = new THREE.Mesh(
        new THREE.BoxGeometry(1.35, 0.03, 0.14),
        new THREE.MeshBasicMaterial({ color: 0xe2e8f0 })
      );
      const disc = new THREE.Mesh(
        new THREE.CircleGeometry(0.68, 20),
        new THREE.MeshBasicMaterial({
          color: 0x38bdf8, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false,
        })
      );
      disc.rotation.x = -Math.PI / 2;
      rotorPivot.add(blade, disc);
      droneGroup.add(rotorPivot);
      rotors.push(rotorPivot);
    }

    // Spray boom & twin volumetric spray cones
    const boom = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.07, 0.07), accentMat);
    boom.position.set(0, -0.58, -0.25);
    droneGroup.add(boom);

    for (const nx of [-0.95, 0.95]) {
      const cone = new THREE.Mesh(
        new THREE.ConeGeometry(1.85, 3.6, 18, 1, true),
        new THREE.MeshBasicMaterial({
          color: 0x22d3ee, transparent: true, opacity: 0.22,
          side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
        })
      );
      cone.position.set(nx, -2.38, -0.25);
      droneGroup.add(cone);
      sprayCones.push(cone);
    }

    droneSimGroup.add(droneGroup);
  }

  function buildSprayParticles() {
    const N = 420;
    const pos = new Float32Array(N * 3);
    particleData = [];
    for (let i = 0; i < N; i++) {
      particleData.push({ life: Math.random(), maxLife: 0.65 + Math.random() * 0.45, vx: 0, vy: 0, vz: 0, active: false });
      pos[i * 3 + 1] = -9999;
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    particleSystem = new THREE.Points(
      geom,
      new THREE.PointsMaterial({
        size: 1.4,
        map: createDropletTexture(),
        transparent: true,
        opacity: 0.88,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        sizeAttenuation: true,
      })
    );
    particleSystem.frustumCulled = false;
    droneSimGroup.add(particleSystem);
  }

  function buildSwathRibbon() {
    const pos = new Float32Array(MAX_SWATH_QUADS * 6 * 3);
    const geom = new THREE.BufferGeometry();
    swathPosAttr = new THREE.BufferAttribute(pos, 3);
    swathPosAttr.setUsage(THREE.DynamicDrawUsage);
    geom.setAttribute('position', swathPosAttr);
    geom.setDrawRange(0, 0);

    swathMesh = new THREE.Mesh(
      geom,
      new THREE.MeshBasicMaterial({
        color: 0x22d3ee,
        transparent: true,
        opacity: 0.28,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    swathMesh.frustumCulled = false;
    droneSimGroup.add(swathMesh);
  }

  function appendSwathSegment(x0, y0, z0, x1, y1, z1, width) {
    if (swathVertexCount + 6 > MAX_SWATH_QUADS * 6) return;
    const dx = x1 - x0, dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.15) return;
    const hw = width * 0.5;
    const px = (-dz / len) * hw;
    const pz = (dx / len) * hw;

    const arr = swathPosAttr.array;
    let o = swathVertexCount * 3;
    // Triangle 1: (0L, 0R, 1L)
    arr[o++] = x0 - px; arr[o++] = y0; arr[o++] = z0 - pz;
    arr[o++] = x0 + px; arr[o++] = y0; arr[o++] = z0 + pz;
    arr[o++] = x1 - px; arr[o++] = y1; arr[o++] = z1 - pz;
    // Triangle 2: (0R, 1R, 1L)
    arr[o++] = x0 + px; arr[o++] = y0; arr[o++] = z0 + pz;
    arr[o++] = x1 + px; arr[o++] = y1; arr[o++] = z1 + pz;
    arr[o++] = x1 - px; arr[o++] = y1; arr[o++] = z1 - pz;

    swathVertexCount += 6;
    swathPosAttr.needsUpdate = true;
    swathMesh.geometry.setDrawRange(0, swathVertexCount);
  }

  function resetSimulation(sampleWorldY) {
    segIdx = 0;
    segDist = 0;
    coveredSprayLen = 0;
    swathVertexCount = 0;
    lastSwathPt = null;
    orthoTrailCoords = [];
    if (swathMesh) swathMesh.geometry.setDrawRange(0, 0);

    // Reset particles off-screen
    if (particleSystem) {
      const arr = particleSystem.geometry.attributes.position.array;
      for (let i = 0; i < particleData.length; i++) {
        particleData[i].active = false;
        arr[i * 3 + 1] = -9999;
      }
      particleSystem.geometry.attributes.position.needsUpdate = true;
    }

    if (segments.length && droneGroup) {
      const s0 = segments[0];
      const startY = s0.fy0 !== undefined ? s0.fy0 : getFlightY(s0.x0, -s0.y0, sampleWorldY).flightY;
      droneGroup.position.set(s0.x0, startY, -s0.y0);
      droneGroup.rotation.y = Math.atan2(s0.x1 - s0.x0, -(s0.y1 - s0.y0));
    }
    updateSimTelemetry(false, false, true);
  }

  function updateSimTelemetry(spraying, overEmpty, isIdle = false) {
    const pct = totalSprayLen > 0 ? Math.min(100.0, (100.0 * coveredSprayLen) / totalSprayLen) : 0;
    const sprayedAreaHa = (coveredSprayLen * swathWidth) / 10000.0;
    const tankLiters = sprayedAreaHa * 12.0; // ~12 L/ha standard drone ULV spray rate

    const covEl = document.getElementById('sim-coverage-label');
    const tankEl = document.getElementById('sim-tank-label');
    const badgeEl = document.getElementById('sim-nozzle-badge');
    if (covEl) covEl.innerText = `${pct.toFixed(1)}%`;
    if (tankEl) tankEl.innerText = `${tankLiters.toFixed(1)} L`;
    if (badgeEl) {
      if (isIdle) {
        badgeEl.innerText = 'READY';
        badgeEl.className = 'px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-700 text-slate-300';
      } else if (overEmpty) {
        badgeEl.innerText = 'NO-SPRAY (EMPTY PATCH)';
        badgeEl.className = 'px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40';
      } else if (spraying) {
        badgeEl.innerText = 'SPRAYING ACTIVE';
        badgeEl.className = 'px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
      } else {
        badgeEl.innerText = 'TURN / REPOSITION';
        badgeEl.className = 'px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-500/20 text-sky-300';
      }
    }
  }

  function stepSimulation(dt, ctx) {
    const { sampleWorldY, camera, controls } = ctx;
    if (!droneGroup || !segments.length || !showDroneGrid) return;

    // Always spin rotors gently when active or hovered
    const rotorSpin = isPlaying ? 32.0 : 8.0;
    for (let i = 0; i < rotors.length; i++) {
      rotors[i].rotation.y += dt * rotorSpin * (i % 2 === 0 ? 1 : -1);
    }

    // Update spray droplet particles
    if (particleSystem) {
      const arr = particleSystem.geometry.attributes.position.array;
      const dp = droneGroup.position;
      const yaw = droneGroup.rotation.y;
      const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
      const { canopyY: localCanopyY } = sampleWorldY(dp.x, dp.z);
      const dropH = Math.max(2.5, dp.y - localCanopyY);

      for (let i = 0; i < particleData.length; i++) {
        const pd = particleData[i];
        if (!pd.active) {
          if (isPlaying && currentDroneState.spraying && Math.random() < 0.38) {
            const nozzleSide = (i % 2 === 0 ? -0.95 : 0.95);
            const wx = dp.x + nozzleSide * cosY;
            const wz = dp.z - nozzleSide * sinY;
            arr[i * 3] = wx + (Math.random() - 0.5) * 0.4;
            arr[i * 3 + 1] = dp.y - 0.55;
            arr[i * 3 + 2] = wz + (Math.random() - 0.5) * 0.4;
            const fallSpeed = Math.max(4.0, dropH * 1.15);
            pd.vx = (Math.random() - 0.5) * (1.2 + dropH * 0.08);
            pd.vy = -fallSpeed - Math.random() * 1.4;
            pd.vz = (Math.random() - 0.5) * (1.2 + dropH * 0.08);
            pd.maxLife = Math.min(1.8, dropH / fallSpeed);
            pd.life = 0;
            pd.active = true;
          }
        } else {
          pd.life += dt;
          if (pd.life >= pd.maxLife) {
            pd.active = false;
            arr[i * 3 + 1] = -9999;
          } else {
            arr[i * 3] += pd.vx * dt;
            arr[i * 3 + 1] += pd.vy * dt;
            arr[i * 3 + 2] += pd.vz * dt;
          }
        }
      }
      particleSystem.geometry.attributes.position.needsUpdate = true;
    }

    if (!isPlaying) return;

    const flightSpeedMps = 7.5 * speedMult;
    let moveRemaining = flightSpeedMps * dt;

    while (moveRemaining > 0 && segIdx < segments.length) {
      const seg = segments[segIdx];
      const remInSeg = seg.len - segDist;
      if (moveRemaining >= remInSeg) {
        if (seg.spray) coveredSprayLen += remInSeg;
        moveRemaining -= remInSeg;
        segIdx++;
        segDist = 0;
      } else {
        if (seg.spray) coveredSprayLen += moveRemaining;
        segDist += moveRemaining;
        moveRemaining = 0;
      }
    }

    if (segIdx >= segments.length) {
      // Loop or pause cleanly at 100% completion
      isPlaying = false;
      document.getElementById('btn-sim-play').innerHTML = '<i class="fa-solid fa-play"></i><span>Replay Spray</span>';
      sprayCones.forEach((c) => { c.visible = false; });
      updateSimTelemetry(false, false, false);
      return;
    }

    const seg = segments[segIdx];
    const t = seg.len > 0 ? segDist / seg.len : 0;
    const lx = seg.x0 + (seg.x1 - seg.x0) * t;
    const ly = seg.y0 + (seg.y1 - seg.y0) * t;
    const wz = -ly;

    const { groundY, canopyY } = sampleWorldY(lx, wz);
    const targetY = seg.fy0 !== undefined ? (seg.fy0 + (seg.fy1 - seg.fy0) * t) : getFlightY(lx, wz, sampleWorldY).flightY;
    const hagActual = targetY - groundY;

    // Smooth altitude & heading interpolation
    droneGroup.position.x = lx;
    droneGroup.position.z = wz;
    droneGroup.position.y += (targetY - droneGroup.position.y) * Math.min(1, dt * 6.0);

    const liveAltEl = document.getElementById('sim-live-alt-label');
    if (liveAltEl) liveAltEl.innerText = `${Math.max(1.0, hagActual).toFixed(1)} m`;

    const targetYaw = Math.atan2(seg.x1 - seg.x0, -(seg.y1 - seg.y0));
    let diff = targetYaw - droneGroup.rotation.y;
    while (diff > Math.PI) diff -= 2 * Math.PI;
    while (diff < -Math.PI) diff += 2 * Math.PI;
    droneGroup.rotation.y += diff * Math.min(1, dt * 8.0);
    // Slight forward pitch while flying
    droneGroup.rotation.x = 0.08;

    currentDroneState = { x: lx, y: droneGroup.position.y, z: wz, yaw: droneGroup.rotation.y, spraying: seg.spray, overEmpty: seg.overEmpty };

    // Nozzle cones scaled to current flight height above tea canopy
    const coneDrop = Math.max(2.5, droneGroup.position.y - canopyY - 0.4);
    sprayCones.forEach((c) => {
      c.visible = seg.spray;
      c.scale.set(1 + coneDrop * 0.04, coneDrop / 3.6, 1 + coneDrop * 0.04);
      c.position.y = -0.58 - coneDrop * 0.5;
    });
    if (beaconMat) {
      beaconMat.color.setHex(seg.overEmpty ? 0xf59e0b : seg.spray ? 0x22c55e : 0x38bdf8);
    }

    // Append swath ribbon on tea canopy
    const swathY = canopyY + 0.35;
    if (seg.spray) {
      if (lastSwathPt) {
        appendSwathSegment(lastSwathPt.x, lastSwathPt.y, lastSwathPt.z, lx, swathY, wz, swathWidth);
      }
      lastSwathPt = { x: lx, y: swathY, z: wz };
      const [lon, lat] = localToLonLat(lx, ly);
      if (!orthoTrailCoords.length || Math.hypot(lx - orthoTrailCoords[orthoTrailCoords.length - 1].lx, ly - orthoTrailCoords[orthoTrailCoords.length - 1].ly) > 2.5) {
        orthoTrailCoords.push({ lon, lat, lx, ly });
      }
    } else {
      lastSwathPt = null;
    }

    if (followDrone && controls && camera) {
      const offset = new THREE.Vector3().subVectors(camera.position, controls.target);
      controls.target.lerp(droneGroup.position, Math.min(1, dt * 5.0));
      camera.position.copy(controls.target).add(offset);
    }

    updateSimTelemetry(seg.spray, seg.overEmpty, false);

    // Sync 2D Ortho GIS drone overlay periodically
    const now = performance.now();
    if (now - lastOrthoSync > 120 && window.TeaOrthoViewer?.updateDroneOverlay) {
      lastOrthoSync = now;
      const [lon, lat] = localToLonLat(lx, ly);
      window.TeaOrthoViewer.updateDroneOverlay([lon, lat], seg.spray, orthoTrailCoords);
    }
  }

  function bindUI(sampleWorldY) {
    const playBtn = document.getElementById('btn-sim-play');
    playBtn.addEventListener('click', () => {
      if (segIdx >= segments.length) resetSimulation(sampleWorldY);
      isPlaying = !isPlaying;
      playBtn.innerHTML = isPlaying
        ? '<i class="fa-solid fa-pause"></i><span>Pause</span>'
        : '<i class="fa-solid fa-play"></i><span>Resume</span>';
    });

    document.getElementById('btn-sim-reset').addEventListener('click', () => {
      isPlaying = false;
      playBtn.innerHTML = '<i class="fa-solid fa-play"></i><span>Start Spray</span>';
      sprayCones.forEach((c) => { c.visible = false; });
      resetSimulation(sampleWorldY);
    });

    document.getElementById('toggle-boundary').addEventListener('change', (e) => {
      showBoundary = e.target.checked;
      if (overlayGroup) overlayGroup.visible = showBoundary;
    });

    document.getElementById('toggle-drone-grid').addEventListener('change', (e) => {
      showDroneGrid = e.target.checked;
      if (droneSimGroup) droneSimGroup.visible = showDroneGrid;
      if (!showDroneGrid && isPlaying) {
        isPlaying = false;
        playBtn.innerHTML = '<i class="fa-solid fa-play"></i><span>Resume</span>';
      }
    });

    document.getElementById('toggle-clear-trees').addEventListener('change', (e) => {
      autoClearTrees = e.target.checked;
      rebuildFlightPathVisual(sampleWorldY);
    });

    document.getElementById('toggle-follow-drone').addEventListener('change', (e) => {
      followDrone = e.target.checked;
    });

    const rebuildPlan = () => {
      generateSprayPath();
      rebuildFlightPathVisual(sampleWorldY);
      resetSimulation(sampleWorldY);
    };

    document.getElementById('slider-swath').addEventListener('input', (e) => {
      swathWidth = parseFloat(e.target.value);
      document.getElementById('label-swath').innerText = `${swathWidth.toFixed(1)} m`;
      rebuildPlan();
    });

    document.getElementById('slider-alt').addEventListener('input', (e) => {
      altitudeAGL = parseFloat(e.target.value);
      document.getElementById('label-alt').innerText = `${altitudeAGL.toFixed(1)} m`;
      rebuildFlightPathVisual(sampleWorldY);
    });

    document.getElementById('slider-heading').addEventListener('input', (e) => {
      headingDeg = parseInt(e.target.value, 10);
      document.getElementById('label-heading').innerText = `${headingDeg}°`;
      rebuildPlan();
    });

    document.getElementById('slider-sim-speed').addEventListener('input', (e) => {
      speedMult = parseFloat(e.target.value);
      document.getElementById('label-sim-speed').innerText = `${speedMult.toFixed(1)}x`;
    });
  }

  async function init(cloudViewer) {
    const ctx = cloudViewer.getContext();
    if (!ctx?.scene) return;

    try {
      const [bRes, eRes] = await Promise.all([
        fetch(new URL('data/Boundary.geojson', window.location.href).href).catch(() => null),
        fetch(new URL('data/Empty_Patch.geojson', window.location.href).href).catch(() => null),
      ]);
      if (bRes?.ok) boundaryGeo = await bRes.json();
      if (eRes?.ok) emptyPatchGeo = await eRes.json();
    } catch (_) {
      return;
    }

    if (!boundaryGeo?.features?.length) return;

    // Resolve metric origin from manifest or boundary centroid
    if (ctx.manifest?.origin) {
      origin = ctx.manifest.origin;
    } else {
      const coords = boundaryGeo.features[0].geometry.coordinates[0];
      const cx = coords.reduce((a, c) => a + c[0], 0) / coords.length;
      const cy = coords.reduce((a, c) => a + c[1], 0) / coords.length;
      origin = {
        center_x: cx, center_y: cy,
        m_per_x: 111320.0 * Math.cos((cy * Math.PI) / 180.0),
        m_per_y: 110540.0,
      };
    }

    boundaryRings = extractRings(boundaryGeo);
    emptyRings = extractRings(emptyPatchGeo);
    boundaryAreaM2 = boundaryRings.reduce((s, r) => s + polygonArea(r), 0);
    emptyAreaM2 = emptyRings.reduce((s, r) => s + polygonArea(r), 0);
    const netHa = Math.max(0, boundaryAreaM2 - emptyAreaM2) / 10000.0;

    document.getElementById('sim-area-label').innerText = `${netHa.toFixed(2)} ha`;
    document.getElementById('sim-area-label').title = `Gross ${(boundaryAreaM2 / 10000.0).toFixed(2)} ha, Excluded ${(emptyAreaM2 / 10000.0).toFixed(2)} ha`;

    cloudCtxRef = ctx;
    maxTreeHag = ctx.maxTreeHag || 0;
    maxTeaHag = ctx.maxTeaHag || 0;
    treesVisible = ctx.treesVisible !== false;

    rootGroup = new THREE.Group();
    ctx.scene.add(rootGroup);

    buildBoundaryOverlays(ctx.sampleWorldY);
    droneSimGroup = new THREE.Group();
    droneSimGroup.visible = showDroneGrid;
    rootGroup.add(droneSimGroup);

    generateSprayPath();
    rebuildFlightPathVisual(ctx.sampleWorldY);
    buildDroneMesh();
    buildSprayParticles();
    buildSwathRibbon();
    resetSimulation(ctx.sampleWorldY);
    sprayCones.forEach((c) => { c.visible = false; });
    updateClearanceHint();

    bindUI(ctx.sampleWorldY);
    cloudViewer.registerFrameCallback((dt) => stepSimulation(dt, cloudViewer.getContext()));
  }

  function onClassFilterChanged(classState) {
    treesVisible = !!classState[5];
    updateClearanceHint();
    if (cloudCtxRef?.sampleWorldY && droneSimGroup) {
      rebuildFlightPathVisual(cloudCtxRef.sampleWorldY);
    }
  }

  function getGeoData() {
    return { boundaryGeo, emptyPatchGeo };
  }

  return { init, getGeoData, onClassFilterChanged };
})();

/**
 * Engine 2: Three.js Custom GLSL + Eye-Dome Lighting (EDL) Point Cloud Viewer
 * Features: True RGB, Classification, Elevation ASL, Canopy HAG, Cross-Section Slicer,
 * EDL Depth Shading, Point Inspector, 3D Distance/Height Measurement, PNG Snapshot.
 */
window.TeaCloudViewer = (() => {
  const CLASS_DEFS = [
    { id: 2, label: 'Ground', color: '#c69f68' },
    { id: 3, label: 'Tea Bushes', color: '#7ee787' },
    { id: 5, label: 'Shade Trees', color: '#14b8a6' },
    { id: 6, label: 'Structures', color: '#f97316' },
    { id: 1, label: 'Unclassified', color: '#94a3b8' },
  ];

  const BG_COLORS = {
    dark: 0x0d1117,
    night: 0x070a13,
    slate: 0x21262d,
    light: 0xe6edf3,
  };

  let scene, camera, renderer, controls;
  let pointsMesh = null;
  let shaderMaterial = null;
  let isActive = true;
  let sceneRadius = 150;

  // Eye-Dome Lighting (EDL) post-processing pipeline (disabled by default for pure True RGB & 60 FPS)
  let edlEnabled = false;
  let edlSupported = false;
  let edlTarget = null;
  let edlScene = null;
  let edlCamera = null;
  let edlMaterial = null;

  // Interactive tool mode: 'orbit' | 'inspect' | 'measure'
  let toolMode = 'orbit';
  let measureGroup = null;
  let measurePoints = [];
  let pointerDownPos = null;

  let rawData = null;
  let terrainGridInfo = null;
  let loadedManifest = null;
  const frameCallbacks = [];
  let lastFrameTime = performance.now();
  const classState = { 1: true, 2: true, 3: true, 5: true, 6: true, other: true };
  let colorMode = 'rgb';
  let elevFilterMode = 'asl';
  let filterMinNorm = 0.0;
  let filterMaxNorm = 1.0;

  const VERTEX_SHADER = `
    attribute float aClass;
    attribute float aElevation;
    attribute float aHag;

    uniform float uPointSize;
    uniform float uSceneScale;
    uniform float uColorMode;     // 0=RGB, 1=Class, 2=Elev, 3=HAG
    uniform float uElevMode;      // 0=ASL, 1=HAG
    uniform float uFilterMin;
    uniform float uFilterMax;
    uniform float uElevMin;
    uniform float uElevMax;
    uniform float uHagMax;
    uniform float uSliceEnabled;
    uniform float uSliceAxis;     // 0=X, 1=Z(North-South)
    uniform float uSliceCenter;
    uniform float uSliceHalfWidth;
    uniform vec4  uClassMaskA;    // (cls1, cls2, cls3/4, cls5)
    uniform vec2  uClassMaskB;    // (cls6, other)

    varying vec3 vColor;
    varying float vVisible;

    float checkClassVisible(float c) {
      if (abs(c - 2.0) < 0.5) return uClassMaskA.y;
      if (abs(c - 3.0) < 0.5 || abs(c - 4.0) < 0.5) return uClassMaskA.z;
      if (abs(c - 5.0) < 0.5) return uClassMaskA.w;
      if (abs(c - 6.0) < 0.5) return uClassMaskB.x;
      if (abs(c - 1.0) < 0.5 || c < 0.5) return uClassMaskA.x;
      return uClassMaskB.y;
    }

    vec3 classPalette(float c) {
      if (abs(c - 2.0) < 0.5) return vec3(0.776, 0.624, 0.408);
      if (abs(c - 3.0) < 0.5 || abs(c - 4.0) < 0.5) return vec3(0.494, 0.906, 0.529);
      if (abs(c - 5.0) < 0.5) return vec3(0.078, 0.722, 0.651);
      if (abs(c - 6.0) < 0.5) return vec3(0.976, 0.451, 0.086);
      return vec3(0.580, 0.639, 0.722);
    }

    vec3 turboRamp(float t) {
      t = clamp(t, 0.0, 1.0);
      vec3 c0 = vec3(0.189, 0.071, 0.232);
      vec3 c1 = vec3(0.149, 0.545, 0.890);
      vec3 c2 = vec3(0.278, 0.886, 0.529);
      vec3 c3 = vec3(0.953, 0.788, 0.204);
      vec3 c4 = vec3(0.855, 0.220, 0.149);
      if (t < 0.25) return mix(c0, c1, t * 4.0);
      if (t < 0.50) return mix(c1, c2, (t - 0.25) * 4.0);
      if (t < 0.75) return mix(c2, c3, (t - 0.50) * 4.0);
      return mix(c3, c4, (t - 0.75) * 4.0);
    }

    vec3 hagRamp(float h) {
      float t = clamp(h / max(uHagMax, 1.0), 0.0, 1.0);
      if (t < 0.04) return vec3(0.776, 0.624, 0.408);
      if (t < 0.16) return mix(vec3(0.494, 0.906, 0.529), vec3(0.133, 0.773, 0.369), (t - 0.04) / 0.12);
      if (t < 0.50) return mix(vec3(0.078, 0.722, 0.651), vec3(0.024, 0.714, 0.831), (t - 0.16) / 0.34);
      return mix(vec3(0.024, 0.714, 0.831), vec3(0.659, 0.333, 0.969), (t - 0.50) / 0.50);
    }

    void main() {
      float clsOk = checkClassVisible(aClass);
      float metric = (uElevMode < 0.5) ? aElevation : aHag;
      float elevOk = (metric >= uFilterMin && metric <= uFilterMax) ? 1.0 : 0.0;

      float sliceCoord = (uSliceAxis < 0.5) ? position.x : -position.z;
      float sliceOk = (uSliceEnabled < 0.5 || abs(sliceCoord - uSliceCenter) <= uSliceHalfWidth) ? 1.0 : 0.0;

      vVisible = clsOk * elevOk * sliceOk;
      if (vVisible < 0.5) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        gl_PointSize = 0.0;
        vColor = vec3(0.0);
        return;
      }

      if (uColorMode < 0.5) {
        vColor = color;
      } else if (uColorMode < 1.5) {
        vColor = classPalette(aClass);
      } else if (uColorMode < 2.5) {
        float denom = max(uElevMax - uElevMin, 0.01);
        vColor = turboRamp((aElevation - uElevMin) / denom);
      } else {
        vColor = hagRamp(aHag);
      }

      vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      gl_PointSize = clamp(uPointSize * (uSceneScale / max(-mvPosition.z, 0.25)), 1.0, 20.0);
    }
  `;

  const FRAGMENT_SHADER = `
    varying vec3 vColor;
    varying float vVisible;

    void main() {
      if (vVisible < 0.5) discard;
      vec2 coord = 2.0 * gl_PointCoord - 1.0;
      if (dot(coord, coord) > 1.0) discard;
      gl_FragColor = vec4(vColor, 1.0);
    }
  `;

  const EDL_VERTEX = `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `;

  const EDL_FRAGMENT = `
    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform vec2 uResolution;
    uniform float uEdlStrength;
    uniform float uNear;
    uniform float uFar;
    varying vec2 vUv;

    float linearizeDepth(float d) {
      float z = d * 2.0 - 1.0;
      return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear));
    }

    void main() {
      vec4 col = texture2D(tDiffuse, vUv);
      float rawD = texture2D(tDepth, vUv).r;
      if (rawD >= 0.9999) {
        gl_FragColor = col;
        return;
      }
      float centerLogD = log2(max(linearizeDepth(rawD), 0.001));
      vec2 texel = 1.6 / uResolution;

      float sum = 0.0;
      sum += max(0.0, centerLogD - log2(max(linearizeDepth(texture2D(tDepth, vUv + vec2( texel.x,  0.0)).r), 0.001)));
      sum += max(0.0, centerLogD - log2(max(linearizeDepth(texture2D(tDepth, vUv + vec2(-texel.x,  0.0)).r), 0.001)));
      sum += max(0.0, centerLogD - log2(max(linearizeDepth(texture2D(tDepth, vUv + vec2( 0.0,  texel.y)).r), 0.001)));
      sum += max(0.0, centerLogD - log2(max(linearizeDepth(texture2D(tDepth, vUv + vec2( 0.0, -texel.y)).r), 0.001)));
      sum += max(0.0, centerLogD - log2(max(linearizeDepth(texture2D(tDepth, vUv + vec2( texel.x,  texel.y)).r), 0.001)));
      sum += max(0.0, centerLogD - log2(max(linearizeDepth(texture2D(tDepth, vUv + vec2(-texel.x,  texel.y)).r), 0.001)));
      sum += max(0.0, centerLogD - log2(max(linearizeDepth(texture2D(tDepth, vUv + vec2( texel.x, -texel.y)).r), 0.001)));
      sum += max(0.0, centerLogD - log2(max(linearizeDepth(texture2D(tDepth, vUv + vec2(-texel.x, -texel.y)).r), 0.001)));

      float shade = exp(-sum * uEdlStrength * 3.0);
      gl_FragColor = vec4(col.rgb * clamp(shade, 0.72, 1.0), col.a);
    }
  `;

  function initEDL(w, h) {
    edlSupported = renderer.capabilities.isWebGL2 || !!renderer.extensions.get('WEBGL_depth_texture');
    if (!edlSupported) return;

    const dpr = renderer.getPixelRatio();
    const rw = Math.max(1, Math.floor(w * dpr));
    const rh = Math.max(1, Math.floor(h * dpr));

    edlTarget = new THREE.WebGLRenderTarget(rw, rh, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
    });
    edlTarget.depthTexture = new THREE.DepthTexture(rw, rh);
    edlTarget.depthTexture.type = THREE.UnsignedIntType;

    edlScene = new THREE.Scene();
    edlCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    edlMaterial = new THREE.ShaderMaterial({
      vertexShader: EDL_VERTEX,
      fragmentShader: EDL_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tDiffuse: { value: edlTarget.texture },
        tDepth: { value: edlTarget.depthTexture },
        uResolution: { value: new THREE.Vector2(rw, rh) },
        uEdlStrength: { value: 0.4 },
        uNear: { value: camera.near },
        uFar: { value: camera.far },
      },
    });
    edlScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), edlMaterial));
  }

  function initScene() {
    const container = document.getElementById('three-engine-container');
    scene = new THREE.Scene();
    scene.background = new THREE.Color(BG_COLORS.dark);

    camera = new THREE.PerspectiveCamera(48, window.innerWidth / window.innerHeight, 0.1, 25000);
    renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    container.appendChild(renderer.domElement);

    controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.autoRotate = false;
    controls.autoRotateSpeed = 1.0;
    controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

    measureGroup = new THREE.Group();
    scene.add(measureGroup);

    initEDL(window.innerWidth, window.innerHeight);
    animate();
  }

  function renderFrame() {
    if (!renderer) return;
    if (edlEnabled && edlSupported && edlTarget && pointsMesh) {
      renderer.setRenderTarget(edlTarget);
      renderer.render(scene, camera);
      renderer.setRenderTarget(null);
      renderer.render(edlScene, edlCamera);
    } else {
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
    }
  }

  function animate() {
    requestAnimationFrame(animate);
    const now = performance.now();
    const dt = Math.min((now - lastFrameTime) / 1000.0, 0.1);
    lastFrameTime = now;
    if (isActive && renderer) {
      for (let i = 0; i < frameCallbacks.length; i++) frameCallbacks[i](dt);
      controls.update();
      renderFrame();
    }
  }

  function computeBrowserHag(lx, ly, elevs, classes) {
    const n = elevs.length;
    const hags = new Float32Array(n);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      if (lx[i] < minX) minX = lx[i]; if (lx[i] > maxX) maxX = lx[i];
      if (ly[i] < minY) minY = ly[i]; if (ly[i] > maxY) maxY = ly[i];
    }

    const cellSize = Math.max(1.5, Math.max(maxX - minX, maxY - minY) / 140.0);
    const nx = Math.max(4, Math.ceil((maxX - minX) / cellSize) + 1);
    const ny = Math.max(4, Math.ceil((maxY - minY) / cellSize) + 1);
    const gridSum = new Float64Array(nx * ny);
    const gridCnt = new Uint32Array(nx * ny);

    let hasGround = false;
    for (let i = 0; i < n; i++) {
      if ((classes[i] & 0x1f) === 2) {
        hasGround = true;
        const gx = Math.min(nx - 1, Math.max(0, Math.floor((lx[i] - minX) / cellSize)));
        const gy = Math.min(ny - 1, Math.max(0, Math.floor((ly[i] - minY) / cellSize)));
        const idx = gy * nx + gx;
        gridSum[idx] += elevs[i];
        gridCnt[idx]++;
      }
    }

    const groundGrid = new Float32Array(nx * ny);
    if (hasGround) {
      let globalSum = 0, globalCnt = 0;
      for (let k = 0; k < nx * ny; k++) {
        if (gridCnt[k] > 0) {
          groundGrid[k] = gridSum[k] / gridCnt[k];
          globalSum += groundGrid[k];
          globalCnt++;
        } else {
          groundGrid[k] = NaN;
        }
      }
      const fallback = globalCnt > 0 ? globalSum / globalCnt : 0;
      // 24-pass flood-fill ensures boundary corners outside sparse ground cells inherit smooth local terrain
      for (let pass = 0; pass < 24; pass++) {
        let changed = false;
        const prev = new Float32Array(groundGrid);
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const idx = y * nx + x;
            if (!Number.isNaN(prev[idx])) continue;
            let s = 0, c = 0;
            if (x > 0 && !Number.isNaN(prev[idx - 1])) { s += prev[idx - 1]; c++; }
            if (x + 1 < nx && !Number.isNaN(prev[idx + 1])) { s += prev[idx + 1]; c++; }
            if (y > 0 && !Number.isNaN(prev[idx - nx])) { s += prev[idx - nx]; c++; }
            if (y + 1 < ny && !Number.isNaN(prev[idx + nx])) { s += prev[idx + nx]; c++; }
            if (c > 0) { groundGrid[idx] = s / c; changed = true; }
          }
        }
        if (!changed) break;
      }
      for (let k = 0; k < nx * ny; k++) {
        if (Number.isNaN(groundGrid[k])) groundGrid[k] = fallback;
      }
      // 2-pass smooth groundGrid to remove single-cell ground outlier spikes
      const gTmp = new Float32Array(groundGrid);
      for (let pass = 0; pass < 2; pass++) {
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const xl = Math.max(0, x - 1), xr = Math.min(nx - 1, x + 1);
            gTmp[y * nx + x] = 0.25 * groundGrid[y * nx + xl] + 0.5 * groundGrid[y * nx + x] + 0.25 * groundGrid[y * nx + xr];
          }
        }
        for (let y = 0; y < ny; y++) {
          const yu = Math.max(0, y - 1), yd = Math.min(ny - 1, y + 1);
          for (let x = 0; x < nx; x++) {
            groundGrid[y * nx + x] = 0.25 * gTmp[yu * nx + x] + 0.5 * gTmp[y * nx + x] + 0.25 * gTmp[yd * nx + x];
          }
        }
      }
    } else {
      groundGrid.fill(Infinity);
      for (let i = 0; i < n; i++) {
        const gx = Math.min(nx - 1, Math.max(0, Math.floor((lx[i] - minX) / cellSize)));
        const gy = Math.min(ny - 1, Math.max(0, Math.floor((ly[i] - minY) / cellSize)));
        const idx = gy * nx + gx;
        if (elevs[i] < groundGrid[idx]) groundGrid[idx] = elevs[i];
      }
    }

    const teaGrid = new Float32Array(groundGrid);
    const fullCanopyGrid = new Float32Array(groundGrid);
    let maxTreeHag = 0.0;
    let maxTeaHag = 0.0;

    for (let i = 0; i < n; i++) {
      const c = classes[i] & 0x1f;
      const gx = Math.min(nx - 1, Math.max(0, Math.floor((lx[i] - minX) / cellSize)));
      const gy = Math.min(ny - 1, Math.max(0, Math.floor((ly[i] - minY) / cellSize)));
      const idx = gy * nx + gx;
      const h = Math.max(0.0, elevs[i] - groundGrid[idx]);

      if (c === 2 || c === 3 || c === 4) {
        const capped = Math.min(elevs[i], groundGrid[idx] + 2.2);
        if (capped > teaGrid[idx]) teaGrid[idx] = capped;
        if ((c === 3 || c === 4) && h > maxTeaHag && h < 3.5) maxTeaHag = h;
      }
      if (c === 2 || c === 3 || c === 4 || c === 5) {
        if (elevs[i] > fullCanopyGrid[idx]) fullCanopyGrid[idx] = elevs[i];
        if (c === 5 && h > maxTreeHag && h < 45.0) maxTreeHag = h;
      }
    }

    // Build smooth canopy envelope (3x3 dilation + 4-pass Gaussian blur) so flight grids stay planar
    const dilated = new Float32Array(fullCanopyGrid);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        let m = fullCanopyGrid[y * nx + x];
        for (let dy = -1; dy <= 1; dy++) {
          const yy = Math.min(ny - 1, Math.max(0, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const xx = Math.min(nx - 1, Math.max(0, x + dx));
            if (fullCanopyGrid[yy * nx + xx] > m) m = fullCanopyGrid[yy * nx + xx];
          }
        }
        dilated[y * nx + x] = m;
      }
    }
    const smoothBuf = new Float32Array(dilated);
    for (let pass = 0; pass < 4; pass++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const xl = Math.max(0, x - 1), xr = Math.min(nx - 1, x + 1);
          smoothBuf[y * nx + x] = 0.25 * dilated[y * nx + xl] + 0.5 * dilated[y * nx + x] + 0.25 * dilated[y * nx + xr];
        }
      }
      for (let y = 0; y < ny; y++) {
        const yu = Math.max(0, y - 1), yd = Math.min(ny - 1, y + 1);
        for (let x = 0; x < nx; x++) {
          dilated[y * nx + x] = 0.25 * smoothBuf[yu * nx + x] + 0.5 * smoothBuf[y * nx + x] + 0.25 * smoothBuf[yd * nx + x];
        }
      }
    }
    for (let k = 0; k < nx * ny; k++) {
      fullCanopyGrid[k] = Math.max(dilated[k], teaGrid[k]);
    }

    let hagMax = 1.0;
    for (let i = 0; i < n; i++) {
      const gx = Math.min(nx - 1, Math.max(0, Math.floor((lx[i] - minX) / cellSize)));
      const gy = Math.min(ny - 1, Math.max(0, Math.floor((ly[i] - minY) / cellSize)));
      const h = Math.max(0.0, elevs[i] - groundGrid[gy * nx + gx]);
      hags[i] = h;
      if (h > hagMax) hagMax = h;
    }
    return {
      hags, hagMin: 0.0, hagMax, minX, maxX, minY, maxY,
      gridMeta: { minX, minY, cellSize, nx, ny, groundGrid, teaGrid, fullCanopyGrid, maxTreeHag, maxTeaHag },
    };
  }

  function buildPointCloudMesh(merged) {
    if (pointsMesh) {
      scene.remove(pointsMesh);
      pointsMesh.geometry.dispose();
    }

    const { positions, colors, classes, elevs, hags, elevMin, elevMax, hagMin, hagMax, count, minX, maxX, minY, maxY, gridMeta } = merged;
    terrainGridInfo = { ...gridMeta, midZ: 0.5 * (elevMin + elevMax) };

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3, true));
    geometry.setAttribute('aClass', new THREE.BufferAttribute(classes, 1, false));
    geometry.setAttribute('aElevation', new THREE.BufferAttribute(elevs, 1));
    geometry.setAttribute('aHag', new THREE.BufferAttribute(hags, 1));
    geometry.computeBoundingSphere();

    sceneRadius = geometry.boundingSphere ? Math.max(geometry.boundingSphere.radius, 10.0) : 100.0;
    const initialSize = parseFloat(document.getElementById('slider-pt-size')?.value) || 1.5;

    shaderMaterial = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      vertexColors: true,
      uniforms: {
        uPointSize: { value: initialSize },
        uSceneScale: { value: sceneRadius * 0.85 },
        uColorMode: { value: 0.0 },
        uElevMode: { value: 0.0 },
        uFilterMin: { value: elevMin },
        uFilterMax: { value: elevMax },
        uElevMin: { value: elevMin },
        uElevMax: { value: elevMax },
        uHagMax: { value: Math.max(hagMax, 2.0) },
        uSliceEnabled: { value: 0.0 },
        uSliceAxis: { value: 0.0 },
        uSliceCenter: { value: 0.0 },
        uSliceHalfWidth: { value: 4.0 },
        uClassMaskA: { value: new THREE.Vector4(1, 1, 1, 1) },
        uClassMaskB: { value: new THREE.Vector2(1, 1) },
      },
    });

    pointsMesh = new THREE.Points(geometry, shaderMaterial);
    scene.add(pointsMesh);

    const step = parseInt(document.getElementById('density-select').value, 10) || 1;
    geometry.setDrawRange(0, Math.max(1, Math.floor(count / step)));

    const classCounts = { 1: 0, 2: 0, 3: 0, 5: 0, 6: 0, other: 0 };
    for (let i = 0; i < count; i++) {
      const c = Math.round(classes[i]) & 0x1f;
      if (c === 2) classCounts[2]++;
      else if (c === 3 || c === 4) classCounts[3]++;
      else if (c === 5) classCounts[5]++;
      else if (c === 6) classCounts[6]++;
      else if (c === 1 || c === 0) classCounts[1]++;
      else classCounts.other++;
    }

    rawData = {
      count, positions, colors, classes, elevs, hags,
      elevMin, elevMax, hagMin, hagMax, classCounts,
      extentX: Math.max(1, maxX - minX),
      extentY: Math.max(1, maxY - minY),
    };

    renderLandCoverSummary();
    renderClassCheckboxes();
    configureSlicerBounds();
    syncElevationSliderBounds();
    updateVisibleStats();
    updateColorbarLegend();
    setCameraPreset('oblique');
  }

  function decodeLasArrays(lasData, alreadyCentered, step = 1, fixedMidZ = null) {
    const pos = lasData.attributes.POSITION.value;
    const rawCount = pos.length / 3;
    const count = Math.ceil(rawCount / step);
    const colorAttr = lasData.attributes.COLOR_0 ? lasData.attributes.COLOR_0.value : null;
    const clsAttr = lasData.attributes.classification ? lasData.attributes.classification.value : null;

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < rawCount; i += step) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }

    const midX = alreadyCentered ? 0.0 : (minX + maxX) / 2.0;
    const midY = alreadyCentered ? 0.0 : (minY + maxY) / 2.0;
    const midZ = fixedMidZ !== null ? fixedMidZ : (minZ + maxZ) / 2.0;

    const isGeo = !alreadyCentered && Math.abs(midX) <= 180.0 && Math.abs(midY) <= 90.0 && (maxX - minX) < 2.0 && (maxY - minY) < 2.0 && (Math.abs(midX) > 1.0 || Math.abs(midY) > 1.0);
    const mLon = isGeo ? 111320.0 * Math.cos((midY * Math.PI) / 180.0) : 1.0;
    const mLat = isGeo ? 110540.0 : 1.0;

    const positions = new Float32Array(count * 3);
    const colors = new Uint8Array(count * 3);
    const classes = new Uint8Array(count);
    const elevs = new Float32Array(count);
    const lx = new Float32Array(count);
    const ly = new Float32Array(count);

    let dst = 0;
    for (let i = 0; i < rawCount; i += step) {
      const mx = (pos[i * 3] - midX) * mLon;
      const my = (pos[i * 3 + 1] - midY) * mLat;
      const mz = pos[i * 3 + 2];

      lx[dst] = mx;
      ly[dst] = my;
      positions[dst * 3] = mx;
      positions[dst * 3 + 1] = mz - midZ;
      positions[dst * 3 + 2] = -my;
      elevs[dst] = mz;

      if (colorAttr) {
        colors[dst * 3] = colorAttr[i * 4];
        colors[dst * 3 + 1] = colorAttr[i * 4 + 1];
        colors[dst * 3 + 2] = colorAttr[i * 4 + 2];
      } else {
        colors[dst * 3] = 87;
        colors[dst * 3 + 1] = 166;
        colors[dst * 3 + 2] = 252;
      }

      classes[dst] = clsAttr ? (clsAttr[i] & 0x1f) : 1;
      dst++;
    }

    return { positions, colors, classes, elevs, lx, ly, minZ, maxZ, count: dst };
  }

  function mergePointParts(parts) {
    if (parts.length === 1) {
      const p = parts[0];
      const hagInfo = computeBrowserHag(p.lx, p.ly, p.elevs, p.classes);
      return {
        positions: p.positions, colors: p.colors, classes: p.classes, elevs: p.elevs,
        elevMin: p.minZ, elevMax: p.maxZ, count: p.count, ...hagInfo,
      };
    }

    let total = 0, elevMin = Infinity, elevMax = -Infinity;
    for (const p of parts) {
      total += p.count;
      if (p.minZ < elevMin) elevMin = p.minZ;
      if (p.maxZ > elevMax) elevMax = p.maxZ;
    }

    const positions = new Float32Array(total * 3);
    const colors = new Uint8Array(total * 3);
    const classes = new Uint8Array(total);
    const elevs = new Float32Array(total);
    const lx = new Float32Array(total);
    const ly = new Float32Array(total);

    let offset = 0;
    for (const p of parts) {
      positions.set(p.positions, offset * 3);
      colors.set(p.colors, offset * 3);
      classes.set(p.classes, offset);
      elevs.set(p.elevs, offset);
      lx.set(p.lx, offset);
      ly.set(p.ly, offset);
      offset += p.count;
    }

    const hagInfo = computeBrowserHag(lx, ly, elevs, classes);
    return { positions, colors, classes, elevs, elevMin, elevMax, count: total, ...hagInfo };
  }

  async function loadLazFiles(urls, alreadyCentered = false, manifest = null) {
    const banner = document.getElementById('loader-banner');
    const bannerText = document.getElementById('loader-text');
    banner.classList.remove('hidden');

    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || window.innerWidth < 768;
    const maxBudget = isMobile ? 1500000 : 3500000;
    const totalDeclared = manifest?.pointCount || 0;
    const step = totalDeclared > maxBudget ? Math.ceil(totalDeclared / maxBudget) : 1;
    const fixedMidZ = manifest?.extentMeters
      ? 0.5 * (manifest.extentMeters.elevMin + manifest.extentMeters.elevMax)
      : null;

    const parts = [];
    for (let idx = 0; idx < urls.length; idx++) {
      bannerText.innerText = urls.length > 1
        ? `Downloading LAZ chunk ${idx + 1}/${urls.length}...`
        : 'Downloading & decompressing LAZ...';
      const resp = await fetch(urls[idx]);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${urls[idx]}`);
      const buf = await resp.arrayBuffer();
      bannerText.innerText = urls.length > 1
        ? `Decompressing LAZ chunk ${idx + 1}/${urls.length}...`
        : 'Decompressing LAZ point cloud...';
      const lasData = await loaders.load(buf, loaders.LASLoader);
      parts.push(decodeLasArrays(lasData, alreadyCentered, step, fixedMidZ));
    }

    bannerText.innerText = 'Building EDL depth shaders & canopy index...';
    buildPointCloudMesh(mergePointParts(parts));
    banner.classList.add('hidden');
  }

  function loadPlyBuffer(arrayBuffer) {
    const plyLoader = new THREE.PLYLoader();
    const geom = plyLoader.parse(arrayBuffer);
    geom.computeBoundingBox();
    geom.center();
    geom.rotateX(-Math.PI / 2);

    const pos = geom.attributes.position.array;
    const count = pos.length / 3;
    const hasColors = !!geom.attributes.color;
    const colors = new Uint8Array(count * 3);
    if (hasColors) {
      const srcCol = geom.attributes.color.array;
      for (let i = 0; i < count * 3; i++) colors[i] = Math.min(255, Math.max(0, Math.round(srcCol[i] * 255)));
    } else {
      colors.fill(128);
    }
    const classes = new Uint8Array(count).fill(1);
    const elevs = new Float32Array(count);
    const lx = new Float32Array(count);
    const ly = new Float32Array(count);
    let elevMin = Infinity, elevMax = -Infinity;

    for (let i = 0; i < count; i++) {
      lx[i] = pos[i * 3];
      ly[i] = -pos[i * 3 + 2];
      const e = pos[i * 3 + 1];
      elevs[i] = e;
      if (e < elevMin) elevMin = e;
      if (e > elevMax) elevMax = e;
    }
    const hagInfo = computeBrowserHag(lx, ly, elevs, classes);
    buildPointCloudMesh({
      positions: new Float32Array(pos),
      colors, classes, elevs, elevMin, elevMax, count, ...hagInfo,
    });
  }

  async function loadLocalFile(file) {
    const banner = document.getElementById('loader-banner');
    const bannerText = document.getElementById('loader-text');
    banner.classList.remove('hidden');
    bannerText.innerText = `Loading ${file.name}...`;
    try {
      const buf = await file.arrayBuffer();
      if (file.name.toLowerCase().endsWith('.ply')) {
        loadPlyBuffer(buf);
      } else {
        const lasData = await loaders.load(buf, loaders.LASLoader);
        buildPointCloudMesh(mergePointParts([decodeLasArrays(lasData, false)]));
      }
      document.getElementById('dataset-badge').classList.add('hidden');
    } catch (err) {
      console.error('Local load failed:', err);
      bannerText.innerText = `Failed to load ${file.name}`;
      setTimeout(() => banner.classList.add('hidden'), 3000);
      return;
    }
    banner.classList.add('hidden');
  }

  function renderLandCoverSummary() {
    if (!rawData) return;
    document.getElementById('area-extent-label').innerText =
      `${rawData.extentX.toFixed(0)} × ${rawData.extentY.toFixed(0)} m`;

    const bar = document.getElementById('coverage-bar');
    const legend = document.getElementById('coverage-legend');
    bar.innerHTML = '';
    legend.innerHTML = '';
    const total = rawData.count || 1;

    for (const def of CLASS_DEFS) {
      const cnt = rawData.classCounts[def.id] || 0;
      if (cnt === 0) continue;
      const pct = (100.0 * cnt) / total;
      const seg = document.createElement('div');
      seg.style.width = `${pct}%`;
      seg.style.background = def.color;
      seg.title = `${def.label}: ${pct.toFixed(1)}%`;
      bar.appendChild(seg);

      if (def.id === 2 || def.id === 3 || def.id === 5) {
        const tag = document.createElement('span');
        tag.innerHTML = `<span class="inline-block w-2 h-2 rounded-full mr-1" style="background:${def.color}"></span>${def.label.split(' ')[0]} ${pct.toFixed(0)}%`;
        legend.appendChild(tag);
      }
    }
  }

  function renderClassCheckboxes() {
    const container = document.getElementById('class-filter-list');
    container.innerHTML = '';
    const total = rawData?.count || 1;

    for (const def of CLASS_DEFS) {
      const cnt = rawData.classCounts[def.id] || 0;
      const pct = ((100.0 * cnt) / total).toFixed(1);
      const row = document.createElement('label');
      row.className = 'flex items-center justify-between px-2 py-1 rounded-lg hover:bg-slate-800/70 cursor-pointer transition';
      row.innerHTML = `
        <span class="flex items-center gap-2 text-slate-200">
          <input type="checkbox" data-cls-id="${def.id}" ${classState[def.id] ? 'checked' : ''} class="cls-checkbox accent-emerald-400 w-3.5 h-3.5 cursor-pointer" />
          <span class="w-2.5 h-2.5 rounded-sm inline-block shrink-0" style="background:${def.color}"></span>
          <span>${def.label} <span class="text-slate-500 text-[10px]">(${def.id})</span></span>
        </span>
        <span class="font-mono text-[10px] text-slate-400">${cnt.toLocaleString()} <span class="text-slate-500">(${pct}%)</span></span>
      `;
      container.appendChild(row);
    }

    container.querySelectorAll('.cls-checkbox').forEach((cb) => {
      cb.addEventListener('change', (e) => {
        classState[parseInt(e.target.dataset.clsId, 10)] = e.target.checked;
        applyClassUniforms();
        updateVisibleStats();
      });
    });
  }

  function applyClassUniforms() {
    if (!shaderMaterial) return;
    shaderMaterial.uniforms.uClassMaskA.value.set(
      classState[1] ? 1.0 : 0.0,
      classState[2] ? 1.0 : 0.0,
      classState[3] ? 1.0 : 0.0,
      classState[5] ? 1.0 : 0.0
    );
    shaderMaterial.uniforms.uClassMaskB.value.set(
      classState[6] ? 1.0 : 0.0,
      classState.other ? 1.0 : 0.0
    );
    window.TeaDroneSim?.onClassFilterChanged?.(classState);
  }

  function configureSlicerBounds() {
    if (!rawData) return;
    const posSlider = document.getElementById('slice-pos-slider');
    if (!posSlider) return;
    const axis = document.getElementById('slice-axis').value;
    const halfSpan = Math.max(10, Math.ceil((axis === 'x' ? rawData.extentX : rawData.extentY) * 0.52));
    posSlider.min = -halfSpan;
    posSlider.max = halfSpan;
    posSlider.value = 0;
    document.getElementById('slice-pos-label').innerText = '0.0 m';
    if (shaderMaterial) shaderMaterial.uniforms.uSliceCenter.value = 0.0;
  }

  function updateColorbarLegend() {
    const card = document.getElementById('colorbar-card');
    if (!rawData || (colorMode !== 'elev' && colorMode !== 'hag')) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    const grad = document.getElementById('colorbar-gradient');
    const lo = colorMode === 'elev' ? rawData.elevMin : rawData.hagMin;
    const hi = colorMode === 'elev' ? rawData.elevMax : rawData.hagMax;
    document.getElementById('colorbar-title').innerText = colorMode === 'elev' ? 'Elevation (ASL)' : 'Canopy Height (HAG)';
    grad.className = colorMode === 'elev' ? 'h-2 w-full rounded-full colorbar-elev' : 'h-2 w-full rounded-full colorbar-hag';
    document.getElementById('colorbar-min').innerText = `${lo.toFixed(1)} m`;
    document.getElementById('colorbar-mid').innerText = `${((lo + hi) * 0.5).toFixed(1)} m`;
    document.getElementById('colorbar-max').innerText = `${hi.toFixed(1)} m`;
  }

  function syncElevationSliderBounds() {
    if (!rawData) return;
    document.getElementById('elev-min-slider').value = Math.round(filterMinNorm * 1000);
    document.getElementById('elev-max-slider').value = Math.round(filterMaxNorm * 1000);
    updateElevationFilter();
  }

  function updateElevationFilter() {
    if (!rawData || !shaderMaterial) return;
    const lo = elevFilterMode === 'asl' ? rawData.elevMin : rawData.hagMin;
    const hi = elevFilterMode === 'asl' ? rawData.elevMax : rawData.hagMax;
    const span = Math.max(hi - lo, 0.01);
    const vMin = lo + filterMinNorm * span;
    const vMax = lo + filterMaxNorm * span;

    document.getElementById('elev-min-label').innerText = `${vMin.toFixed(1)} m`;
    document.getElementById('elev-max-label').innerText = `${vMax.toFixed(1)} m`;
    const fill = document.getElementById('elev-slider-fill');
    fill.style.left = `${filterMinNorm * 100}%`;
    fill.style.width = `${Math.max(0, (filterMaxNorm - filterMinNorm) * 100)}%`;

    shaderMaterial.uniforms.uElevMode.value = elevFilterMode === 'asl' ? 0.0 : 1.0;
    shaderMaterial.uniforms.uFilterMin.value = vMin - 0.001;
    shaderMaterial.uniforms.uFilterMax.value = vMax + 0.001;
    updateVisibleStats(vMin - 0.001, vMax + 0.001);
  }

  function isPointVisible(i, vMin, vMax) {
    const c = Math.round(rawData.classes[i]) & 0x1f;
    const clsOk =
      c === 2 ? classState[2]
      : (c === 3 || c === 4) ? classState[3]
      : c === 5 ? classState[5]
      : c === 6 ? classState[6]
      : (c === 1 || c === 0) ? classState[1]
      : classState.other;
    if (!clsOk) return false;

    const metric = elevFilterMode === 'asl' ? rawData.elevs[i] : rawData.hags[i];
    if (metric < vMin || metric > vMax) return false;

    if (shaderMaterial && shaderMaterial.uniforms.uSliceEnabled.value > 0.5) {
      const axis = shaderMaterial.uniforms.uSliceAxis.value;
      const coord = axis < 0.5 ? rawData.positions[i * 3] : -rawData.positions[i * 3 + 2];
      if (Math.abs(coord - shaderMaterial.uniforms.uSliceCenter.value) > shaderMaterial.uniforms.uSliceHalfWidth.value) {
        return false;
      }
    }
    return true;
  }

  function updateVisibleStats(vMinOpt, vMaxOpt) {
    if (!rawData) return;
    const lo = elevFilterMode === 'asl' ? rawData.elevMin : rawData.hagMin;
    const hi = elevFilterMode === 'asl' ? rawData.elevMax : rawData.hagMax;
    const span = Math.max(hi - lo, 0.01);
    const vMin = vMinOpt ?? lo + filterMinNorm * span - 0.001;
    const vMax = vMaxOpt ?? lo + filterMaxNorm * span + 0.001;
    const step = parseInt(document.getElementById('density-select').value, 10) || 1;
    const limit = Math.max(1, Math.floor(rawData.count / step));

    let visible = 0;
    for (let i = 0; i < limit; i++) {
      if (isPointVisible(i, vMin, vMax)) visible++;
    }
    document.getElementById('visible-points-label').innerText =
      `Visible: ${visible.toLocaleString()} / ${limit.toLocaleString()}`;
    document.getElementById('status-text').innerText = `${visible.toLocaleString()} pts`;
  }

  function pickScreenPoint(clientX, clientY) {
    if (!rawData || !camera || !renderer) return null;
    const rect = renderer.domElement.getBoundingClientRect();
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;

    const lo = elevFilterMode === 'asl' ? rawData.elevMin : rawData.hagMin;
    const hi = elevFilterMode === 'asl' ? rawData.elevMax : rawData.hagMax;
    const span = Math.max(hi - lo, 0.01);
    const vMin = lo + filterMinNorm * span - 0.001;
    const vMax = lo + filterMaxNorm * span + 0.001;

    const stride = Math.max(1, Math.floor(rawData.count / 350000));
    const vec = new THREE.Vector3();
    let bestIdx = -1;
    let bestScore = Infinity;
    const pxThresh = (14.0 / Math.min(rect.width, rect.height)) * 2.0;

    for (let i = 0; i < rawData.count; i += stride) {
      if (!isPointVisible(i, vMin, vMax)) continue;
      vec.set(rawData.positions[i * 3], rawData.positions[i * 3 + 1], rawData.positions[i * 3 + 2]);
      vec.project(camera);
      if (vec.z < -1 || vec.z > 1) continue;
      const dx = vec.x - ndcX;
      const dy = vec.y - ndcY;
      const d2 = dx * dx + dy * dy;
      if (d2 < pxThresh * pxThresh) {
        const score = d2 + (vec.z + 1) * 0.0002;
        if (score < bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
    }
    return bestIdx;
  }

  function clearProbe() {
    measurePoints = [];
    while (measureGroup.children.length > 0) {
      const ch = measureGroup.children[0];
      measureGroup.remove(ch);
      ch.geometry?.dispose();
      ch.material?.dispose();
    }
    document.getElementById('probe-card').classList.add('hidden');
  }

  function handleCanvasPick(idx) {
    if (idx === null || idx < 0) return;
    const p = new THREE.Vector3(
      rawData.positions[idx * 3],
      rawData.positions[idx * 3 + 1],
      rawData.positions[idx * 3 + 2]
    );
    const clsId = Math.round(rawData.classes[idx]) & 0x1f;
    const clsDef = CLASS_DEFS.find((d) => d.id === clsId) || { label: `Class ${clsId}`, color: '#94a3b8' };
    const card = document.getElementById('probe-card');
    const title = document.getElementById('probe-title');
    const body = document.getElementById('probe-body');

    if (toolMode === 'inspect') {
      clearProbe();
      const sphere = new THREE.Mesh(
        new THREE.SphereGeometry(Math.max(0.25, sceneRadius * 0.008), 16, 16),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
      );
      sphere.position.copy(p);
      measureGroup.add(sphere);

      const r = rawData.colors[idx * 3];
      const g = rawData.colors[idx * 3 + 1];
      const b = rawData.colors[idx * 3 + 2];

      title.innerText = 'Point Inspector';
      body.innerHTML = `
        <div>Class: <span style="color:${clsDef.color}">${clsDef.label} (${clsId})</span></div>
        <div>Elev ASL: <span class="text-sky-300">${rawData.elevs[idx].toFixed(2)} m</span></div>
        <div>Canopy HAG: <span class="text-emerald-300">${rawData.hags[idx].toFixed(2)} m</span></div>
        <div>Local XY: ${p.x.toFixed(2)}, ${(-p.z).toFixed(2)} m</div>
        <div>RGB: (${r}, ${g}, ${b})</div>
      `;
      card.classList.remove('hidden');
    } else if (toolMode === 'measure') {
      if (measurePoints.length >= 2) clearProbe();
      measurePoints.push({ pos: p, elev: rawData.elevs[idx] });

      const marker = new THREE.Mesh(
        new THREE.SphereGeometry(Math.max(0.25, sceneRadius * 0.008), 16, 16),
        new THREE.MeshBasicMaterial({ color: measurePoints.length === 1 ? 0x22c55e : 0xf59e0b })
      );
      marker.position.copy(p);
      measureGroup.add(marker);

      title.innerText = '3D Measurement';
      if (measurePoints.length === 1) {
        body.innerHTML = `<div>Point A set (${rawData.elevs[idx].toFixed(2)} m ASL). Click Point B...</div>`;
      } else {
        const a = measurePoints[0];
        const bPt = measurePoints[1];
        const lineGeom = new THREE.BufferGeometry().setFromPoints([a.pos, bPt.pos]);
        const line = new THREE.Line(lineGeom, new THREE.LineBasicMaterial({ color: 0xfacc15 }));
        measureGroup.add(line);

        const dist3D = a.pos.distanceTo(bPt.pos);
        const distXY = Math.hypot(bPt.pos.x - a.pos.x, bPt.pos.z - a.pos.z);
        const dZ = bPt.elev - a.elev;
        body.innerHTML = `
          <div>3D Distance: <span class="text-amber-300 font-bold">${dist3D.toFixed(2)} m</span></div>
          <div>Horizontal (XY): <span class="text-sky-300">${distXY.toFixed(2)} m</span></div>
          <div>Height Delta (ΔZ): <span class="text-emerald-300">${dZ >= 0 ? '+' : ''}${dZ.toFixed(2)} m</span></div>
        `;
      }
      card.classList.remove('hidden');
    }
  }

  function setCameraPreset(preset) {
    if (!camera || !controls) return;
    const d = sceneRadius * 1.45;
    controls.target.set(0, 0, 0);
    if (preset === 'top') camera.position.set(0, d * 1.35, 0.01);
    else if (preset === 'side') camera.position.set(d * 1.35, d * 0.12, 0);
    else camera.position.set(d * 0.65, d * 0.72, d * 0.95);
    camera.lookAt(0, 0, 0);
    controls.update();
  }

  function bindUIEvents() {
    document.querySelectorAll('.color-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        colorMode = btn.dataset.colorMode;
        const mapMode = { rgb: 0.0, class: 1.0, elev: 2.0, hag: 3.0 };
        const labels = { rgb: 'True RGB', class: 'Classification', elev: 'Elevation ASL', hag: 'Canopy HAG' };
        if (shaderMaterial) shaderMaterial.uniforms.uColorMode.value = mapMode[colorMode];
        document.getElementById('active-color-label').innerText = labels[colorMode];
        document.querySelectorAll('.color-mode-btn').forEach((b) => {
          b.className = b === btn
            ? 'color-mode-btn px-1.5 py-1.5 rounded-lg text-[10px] bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-semibold transition'
            : 'color-mode-btn px-1.5 py-1.5 rounded-lg text-[10px] text-slate-400 hover:text-slate-200 font-medium transition';
        });
        updateColorbarLegend();
      });
    });

    // Interactive Tool modes (Orbit / Inspect / Measure)
    const toolMap = { 'tool-orbit': 'orbit', 'tool-inspect': 'inspect', 'tool-measure': 'measure' };
    Object.entries(toolMap).forEach(([id, mode]) => {
      document.getElementById(id).addEventListener('click', () => {
        toolMode = mode;
        document.querySelectorAll('.tool-mode-btn').forEach((b) => {
          const active = b.id === id;
          b.className = active
            ? 'tool-mode-btn px-2.5 py-1 rounded-lg text-[11px] bg-sky-500/20 text-sky-300 border border-sky-500/30 font-medium flex items-center gap-1.5'
            : 'tool-mode-btn px-2.5 py-1 rounded-lg text-[11px] text-slate-400 hover:text-slate-200 font-medium flex items-center gap-1.5';
        });
        renderer.domElement.style.cursor = mode === 'orbit' ? 'grab' : 'crosshair';
      });
    });

    renderer.domElement.addEventListener('pointerdown', (e) => {
      pointerDownPos = { x: e.clientX, y: e.clientY };
    });
    renderer.domElement.addEventListener('pointerup', (e) => {
      if (toolMode === 'orbit' || !pointerDownPos) return;
      const distMoved = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
      if (distMoved < 5) {
        const idx = pickScreenPoint(e.clientX, e.clientY);
        handleCanvasPick(idx);
      }
      pointerDownPos = null;
    });
    document.getElementById('btn-clear-probe').addEventListener('click', clearProbe);

    // Quick class presets
    document.getElementById('btn-cls-all').addEventListener('click', () => {
      Object.keys(classState).forEach((k) => { classState[k] = true; });
      renderClassCheckboxes(); applyClassUniforms(); updateVisibleStats();
    });
    document.getElementById('btn-cls-tea').addEventListener('click', () => {
      Object.keys(classState).forEach((k) => { classState[k] = false; });
      classState[3] = true;
      renderClassCheckboxes(); applyClassUniforms(); updateVisibleStats();
    });
    document.getElementById('btn-cls-trees').addEventListener('click', () => {
      Object.keys(classState).forEach((k) => { classState[k] = false; });
      classState[5] = true;
      renderClassCheckboxes(); applyClassUniforms(); updateVisibleStats();
    });

    // Elevation mode switch (ASL vs HAG)
    const btnAsl = document.getElementById('btn-elev-mode-asl');
    const btnHag = document.getElementById('btn-elev-mode-hag');
    btnAsl.addEventListener('click', () => {
      elevFilterMode = 'asl';
      btnAsl.className = 'px-1.5 py-0.5 rounded bg-sky-500/25 text-sky-300 font-medium';
      btnHag.className = 'px-1.5 py-0.5 rounded text-slate-400 hover:text-slate-200 font-medium';
      filterMinNorm = 0.0; filterMaxNorm = 1.0;
      syncElevationSliderBounds();
    });
    btnHag.addEventListener('click', () => {
      elevFilterMode = 'hag';
      btnHag.className = 'px-1.5 py-0.5 rounded bg-sky-500/25 text-sky-300 font-medium';
      btnAsl.className = 'px-1.5 py-0.5 rounded text-slate-400 hover:text-slate-200 font-medium';
      filterMinNorm = 0.0; filterMaxNorm = 1.0;
      syncElevationSliderBounds();
    });

    const minSlider = document.getElementById('elev-min-slider');
    const maxSlider = document.getElementById('elev-max-slider');
    minSlider.addEventListener('input', () => {
      let vMin = parseInt(minSlider.value, 10);
      const vMax = parseInt(maxSlider.value, 10);
      if (vMin > vMax) { vMin = vMax; minSlider.value = vMin; }
      filterMinNorm = vMin / 1000.0;
      updateElevationFilter();
    });
    maxSlider.addEventListener('input', () => {
      const vMin = parseInt(minSlider.value, 10);
      let vMax = parseInt(maxSlider.value, 10);
      if (vMax < vMin) { vMax = vMin; maxSlider.value = vMax; }
      filterMaxNorm = vMax / 1000.0;
      updateElevationFilter();
    });
    document.getElementById('btn-reset-elev').addEventListener('click', () => {
      filterMinNorm = 0.0; filterMaxNorm = 1.0;
      syncElevationSliderBounds();
    });

    // Cross-section slicer (optional UI elements)
    document.getElementById('toggle-slice')?.addEventListener('change', (e) => {
      const on = e.target.checked;
      document.getElementById('slice-controls')?.classList.toggle('hidden', !on);
      if (shaderMaterial) shaderMaterial.uniforms.uSliceEnabled.value = on ? 1.0 : 0.0;
      updateVisibleStats();
    });
    document.getElementById('slice-axis')?.addEventListener('change', (e) => {
      if (shaderMaterial) shaderMaterial.uniforms.uSliceAxis.value = e.target.value === 'x' ? 0.0 : 1.0;
      configureSlicerBounds();
      updateVisibleStats();
    });
    document.getElementById('slice-pos-slider')?.addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      const lbl = document.getElementById('slice-pos-label');
      if (lbl) lbl.innerText = `${v.toFixed(1)} m`;
      if (shaderMaterial) shaderMaterial.uniforms.uSliceCenter.value = v;
      updateVisibleStats();
    });
    document.getElementById('slice-width-slider')?.addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      const lbl = document.getElementById('slice-width-label');
      if (lbl) lbl.innerText = `${v.toFixed(1)} m`;
      if (shaderMaterial) shaderMaterial.uniforms.uSliceHalfWidth.value = v * 0.5;
      updateVisibleStats();
    });

    // EDL Depth Shading controls (optional UI elements)
    document.getElementById('toggle-edl')?.addEventListener('change', (e) => {
      edlEnabled = e.target.checked;
    });
    document.getElementById('slider-edl')?.addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      const lbl = document.getElementById('label-edl-strength');
      if (lbl) lbl.innerText = v.toFixed(1);
      if (edlMaterial) edlMaterial.uniforms.uEdlStrength.value = v;
    });

    // Snapshot PNG
    document.getElementById('btn-snapshot').addEventListener('click', () => {
      renderFrame();
      const link = document.createElement('a');
      link.download = 'assam_tea_garden_3d.png';
      link.href = renderer.domElement.toDataURL('image/png');
      link.click();
    });

    // DEM0 controls
    document.getElementById('slider-pt-size').addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      document.getElementById('label-pt-size').innerText = `${v.toFixed(1)} px`;
      if (shaderMaterial) shaderMaterial.uniforms.uPointSize.value = v;
    });
    document.getElementById('toggle-rotate').addEventListener('change', (e) => {
      if (controls) controls.autoRotate = e.target.checked;
    });
    document.getElementById('bg-select').addEventListener('change', (e) => {
      const hex = BG_COLORS[e.target.value] ?? BG_COLORS.dark;
      if (scene) scene.background.setHex(hex);
    });
    document.getElementById('density-select').addEventListener('change', (e) => {
      const step = parseInt(e.target.value, 10) || 1;
      if (pointsMesh && rawData) {
        pointsMesh.geometry.setDrawRange(0, Math.max(1, Math.floor(rawData.count / step)));
      }
      updateVisibleStats();
    });
    document.getElementById('cam-oblique').addEventListener('click', () => setCameraPreset('oblique'));
    document.getElementById('cam-top').addEventListener('click', () => setCameraPreset('top'));
    document.getElementById('cam-side').addEventListener('click', () => setCameraPreset('side'));

    // Local file picker & drag-drop (drag-drop still works even if picker button hidden)
    document.getElementById('local-cloud-input')?.addEventListener('change', (e) => {
      if (e.target.files?.[0]) loadLocalFile(e.target.files[0]);
    });
    const dropOverlay = document.getElementById('drop-overlay');
    window.addEventListener('dragover', (e) => { e.preventDefault(); dropOverlay.classList.remove('hidden'); });
    window.addEventListener('dragleave', (e) => { if (e.target === document.documentElement) dropOverlay.classList.add('hidden'); });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dropOverlay.classList.add('hidden');
      if (e.dataTransfer.files?.[0]) loadLocalFile(e.dataTransfer.files[0]);
    });
  }

  async function init(manifest = null) {
    loadedManifest = manifest;
    initScene();
    bindUIEvents();

    if (manifest?.name?.toLowerCase().includes('sample')) {
      document.getElementById('dataset-badge').classList.remove('hidden');
    }

    try {
      if (manifest?.files?.length) {
        const urls = manifest.files.map((f) => new URL(f, window.location.href).href);
        await loadLazFiles(urls, !!manifest.localCentered, manifest);
        return;
      }

      for (const candidate of ['data/Tea_Garden_Compressed.laz', 'Tea_Garden_Compressed.laz']) {
        const abs = new URL(candidate, window.location.href).href;
        const head = await fetch(abs, { method: 'HEAD' }).catch(() => null);
        if (head?.ok) {
          await loadLazFiles([abs], false);
          return;
        }
      }

      const plyHead = await fetch(new URL('cloud.ply', window.location.href).href, { method: 'HEAD' }).catch(() => null);
      if (plyHead?.ok) {
        const buf = await (await fetch(new URL('cloud.ply', window.location.href).href)).arrayBuffer();
        loadPlyBuffer(buf);
        return;
      }

      document.getElementById('status-text').innerText = 'Drop .laz / .ply file';
    } catch (err) {
      console.error('Point cloud startup failed:', err);
      document.getElementById('loader-text').innerText = 'Failed to load point cloud.';
      setTimeout(() => document.getElementById('loader-banner').classList.add('hidden'), 3500);
    }
  }

  function setActive(active) {
    isActive = active;
    if (active) resize();
  }

  function resize() {
    if (!camera || !renderer) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);

    if (edlTarget && edlMaterial) {
      const dpr = renderer.getPixelRatio();
      const rw = Math.max(1, Math.floor(w * dpr));
      const rh = Math.max(1, Math.floor(h * dpr));
      edlTarget.setSize(rw, rh);
      edlMaterial.uniforms.uResolution.value.set(rw, rh);
    }
  }

  function sampleWorldY(worldX, worldZ) {
    if (!terrainGridInfo) return { groundY: 0, canopyY: 0, fullCanopyY: 0 };
    const { minX, minY, cellSize, nx, ny, groundGrid, teaGrid, fullCanopyGrid, midZ } = terrainGridInfo;
    const lx = worldX;
    const ly = -worldZ;
    const fx = Math.min(nx - 1.001, Math.max(0, (lx - minX) / cellSize));
    const fy = Math.min(ny - 1.001, Math.max(0, (ly - minY) / cellSize));
    const gx = Math.floor(fx);
    const gy = Math.floor(fy);
    const tx = fx - gx;
    const ty = fy - gy;
    const i00 = gy * nx + gx, i10 = i00 + 1, i01 = i00 + nx, i11 = i01 + 1;
    const gZ = (1 - tx) * (1 - ty) * groundGrid[i00] + tx * (1 - ty) * groundGrid[i10]
             + (1 - tx) * ty * groundGrid[i01] + tx * ty * groundGrid[i11];
    const cZ = (1 - tx) * (1 - ty) * teaGrid[i00] + tx * (1 - ty) * teaGrid[i10]
             + (1 - tx) * ty * teaGrid[i01] + tx * ty * teaGrid[i11];
    const fZ = (1 - tx) * (1 - ty) * fullCanopyGrid[i00] + tx * (1 - ty) * fullCanopyGrid[i10]
             + (1 - tx) * ty * fullCanopyGrid[i01] + tx * ty * fullCanopyGrid[i11];
    return { groundY: gZ - midZ, canopyY: cZ - midZ, fullCanopyY: fZ - midZ };
  }

  return {
    init, setActive, resize,
    resetCamera: () => setCameraPreset('oblique'),
    registerFrameCallback: (fn) => frameCallbacks.push(fn),
    getContext: () => ({
      scene, camera, controls, sampleWorldY,
      manifest: loadedManifest,
      maxTreeHag: terrainGridInfo?.maxTreeHag || 0,
      maxTeaHag: terrainGridInfo?.maxTeaHag || 0,
      treesVisible: !!classState[5],
    }),
  };
})();

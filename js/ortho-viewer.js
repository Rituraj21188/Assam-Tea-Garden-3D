/**
 * Engine 1: MapLibre GL JS + PMTiles Orthomosaic Viewer
 * Adapted & enhanced from Rituraj21188/Urban_Planning for Assam Tea Garden GIS.
 */
window.TeaOrthoViewer = (() => {
  let map = null;
  let orthoBounds = null;
  let pmtilesArchive = null;
  let resolvedPmtilesUrl = null;
  let removeBlackBorder = false;
  let isInitialized = false;
  let pendingFootprint = null;

  const BASEMAPS = {
    satellite: {
      tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
      attribution: '&copy; Esri World Imagery',
    },
    osm: {
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      attribution: '&copy; OpenStreetMap',
    },
    dark: {
      tiles: ['https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png'],
      attribution: '&copy; CARTO',
    },
  };

  async function resolvePmtilesUrl(manifestOrtho) {
    const candidates = [
      manifestOrtho,
      'data/Tea_Garden_Ortho.pmtiles',
      'Tea_Garden_Ortho.pmtiles',
    ].filter(Boolean);

    for (const rel of candidates) {
      const abs = new URL(rel, window.location.href).href;
      try {
        const res = await fetch(abs, { method: 'HEAD' });
        if (res.ok) return abs;
      } catch (_) {
        // Ignore and try next candidate
      }
    }
    return null;
  }

  function setupProtocol() {
    const tileCanvas = document.createElement('canvas');
    tileCanvas.width = 256;
    tileCanvas.height = 256;
    const ctx = tileCanvas.getContext('2d', { willReadFrequently: true });
    const baseProtocol = new pmtiles.Protocol();

    maplibregl.addProtocol('pmtiles', (params, abortController) => {
      return new Promise((resolve, reject) => {
        baseProtocol
          .tile(params, abortController)
          .then((response) => {
            if (!removeBlackBorder || !response || !response.data) {
              return resolve(response);
            }
            const blob = new Blob([response.data]);
            createImageBitmap(blob)
              .then((bitmap) => {
                ctx.clearRect(0, 0, 256, 256);
                ctx.drawImage(bitmap, 0, 0);
                const imgData = ctx.getImageData(0, 0, 256, 256);
                const px = imgData.data;
                for (let i = 0; i < px.length; i += 4) {
                  const r = px[i], g = px[i + 1], b = px[i + 2];
                  if (r < 24 && g < 24 && b < 24 && Math.abs(r - g) <= 10 && Math.abs(g - b) <= 10) {
                    px[i + 3] = 0;
                  }
                }
                ctx.putImageData(imgData, 0, 0);
                tileCanvas.toBlob((processed) => {
                  processed.arrayBuffer().then((buf) => resolve({ data: new Uint8Array(buf) }));
                }, 'image/png');
              })
              .catch(() => resolve(response));
          })
          .catch(reject);
      });
    });
    return baseProtocol;
  }

  function applyPaintSettings() {
    if (!map || !map.getLayer('local-ortho-layer')) return;
    const opacity = parseFloat(document.getElementById('slider-opacity').value) / 100.0;
    const bright = parseInt(document.getElementById('slider-bright').value, 10) / 100.0;
    const contrast = parseInt(document.getElementById('slider-contrast').value, 10) / 100.0;
    map.setPaintProperty('local-ortho-layer', 'raster-opacity', opacity);
    map.setPaintProperty('local-ortho-layer', 'raster-brightness-max', Math.max(0.2, 1.0 - bright));
    map.setPaintProperty('local-ortho-layer', 'raster-contrast', contrast);
  }

  function addFootprintLayer(boundsWgs84) {
    if (!map || !map.isStyleLoaded() || !boundsWgs84) return;
    const [[minLon, minLat], [maxLon, maxLat]] = boundsWgs84;
    const geojson = {
      type: 'Feature',
      geometry: {
        type: 'Polygon',
        coordinates: [[[minLon, minLat], [maxLon, minLat], [maxLon, maxLat], [minLon, maxLat], [minLon, minLat]]],
      },
    };
    if (map.getSource('cloud-footprint')) {
      map.getSource('cloud-footprint').setData(geojson);
      return;
    }
    map.addSource('cloud-footprint', { type: 'geojson', data: geojson });
    map.addLayer({
      id: 'cloud-footprint-line',
      type: 'line',
      source: 'cloud-footprint',
      paint: { 'line-color': '#38bdf8', 'line-width': 2, 'line-dasharray': [3, 2] },
    });
  }

  async function init(manifest = null) {
    if (isInitialized) return;
    isInitialized = true;

    const baseProtocol = setupProtocol();
    resolvedPmtilesUrl = await resolvePmtilesUrl(manifest?.orthoFile);

    const defaultCenter = manifest?.boundsWgs84
      ? [
          0.5 * (manifest.boundsWgs84[0][0] + manifest.boundsWgs84[1][0]),
          0.5 * (manifest.boundsWgs84[0][1] + manifest.boundsWgs84[1][1]),
        ]
      : [94.21, 26.75]; // Jorhat / Upper Assam default

    map = new maplibregl.Map({
      container: 'map-engine-container',
      style: {
        version: 8,
        sources: {
          'basemap-tiles': {
            type: 'raster',
            tiles: BASEMAPS.satellite.tiles,
            tileSize: 256,
            attribution: BASEMAPS.satellite.attribution,
          },
        },
        layers: [{ id: 'basemap-layer', type: 'raster', source: 'basemap-tiles', minzoom: 0, maxzoom: 22 }],
      },
      center: defaultCenter,
      zoom: 16,
      pitch: 25,
      antialias: true,
    });

    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true, showCompass: true }), 'bottom-right');

    map.on('load', async () => {
      if (pendingFootprint) addFootprintLayer(pendingFootprint);
      else if (manifest?.boundsWgs84) addFootprintLayer(manifest.boundsWgs84);

      if (!resolvedPmtilesUrl) {
        document.getElementById('ortho-bounds-text').innerText =
          'No Tea_Garden_Ortho.pmtiles found yet. Run Cell 7 in Kaggle notebook.';
        return;
      }

      try {
        pmtilesArchive = new pmtiles.PMTiles(resolvedPmtilesUrl);
        baseProtocol.add(pmtilesArchive);
        const header = await pmtilesArchive.getHeader();
        orthoBounds = [
          [header.minLon, header.minLat],
          [header.maxLon, header.maxLat],
        ];

        map.addSource('local-ortho-source', {
          type: 'raster',
          url: `pmtiles://${resolvedPmtilesUrl}`,
          tileSize: 256,
          minzoom: header.minZoom,
          maxzoom: header.maxZoom,
        });

        map.addLayer({
          id: 'local-ortho-layer',
          type: 'raster',
          source: 'local-ortho-source',
          paint: {
            'raster-opacity': 1.0,
            'raster-brightness-max': 0.90,
            'raster-contrast': 0.10,
            'raster-fade-duration': 0,
          },
        });

        applyPaintSettings();
        map.fitBounds(orthoBounds, { padding: 40, duration: 900 });

        document.getElementById('ortho-bounds-text').innerText =
          `Zoom ${header.minZoom}–${header.maxZoom} | [${header.minLon.toFixed(4)}, ${header.minLat.toFixed(4)}]`;
      } catch (err) {
        console.error('Ortho PMTiles load error:', err);
        document.getElementById('ortho-bounds-text').innerText = 'Failed to read PMTiles header.';
      }

      await addBoundaryAndDroneLayers();
    });

    bindEvents();
  }

  async function addBoundaryAndDroneLayers() {
    if (!map) return;
    try {
      const [bRes, eRes] = await Promise.all([
        fetch(new URL('data/Boundary.geojson', window.location.href).href).catch(() => null),
        fetch(new URL('data/Empty_Patch.geojson', window.location.href).href).catch(() => null),
      ]);
      if (bRes?.ok) {
        const bJson = await bRes.json();
        map.addSource('garden-boundary', { type: 'geojson', data: bJson });
        map.addLayer({ id: 'garden-boundary-fill', type: 'fill', source: 'garden-boundary', paint: { 'fill-color': '#22d3ee', 'fill-opacity': 0.06 } });
        map.addLayer({ id: 'garden-boundary-line', type: 'line', source: 'garden-boundary', paint: { 'line-color': '#22d3ee', 'line-width': 2.5 } });
      }
      if (eRes?.ok) {
        const eJson = await eRes.json();
        map.addSource('empty-patch', { type: 'geojson', data: eJson });
        map.addLayer({ id: 'empty-patch-fill', type: 'fill', source: 'empty-patch', paint: { 'fill-color': '#f59e0b', 'fill-opacity': 0.25 } });
        map.addLayer({ id: 'empty-patch-line', type: 'line', source: 'empty-patch', paint: { 'line-color': '#f59e0b', 'line-width': 2, 'line-dasharray': [2, 2] } });
      }
    } catch (_) {}

    map.addSource('drone-trail', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'drone-trail-pts', type: 'circle', source: 'drone-trail', paint: { 'circle-radius': 4.5, 'circle-color': '#22d3ee', 'circle-opacity': 0.45 } });

    map.addSource('drone-pos', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'drone-pos-dot',
      type: 'circle',
      source: 'drone-pos',
      paint: {
        'circle-radius': 7,
        'circle-color': ['case', ['get', 'spraying'], '#22c55e', '#f59e0b'],
        'circle-stroke-width': 2.5,
        'circle-stroke-color': '#ffffff',
      },
    });
  }

  function updateDroneOverlay(lonLat, isSpraying, trailCoords) {
    if (!map || !map.isStyleLoaded()) return;
    const posSrc = map.getSource('drone-pos');
    if (posSrc) {
      posSrc.setData({
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: { spraying: !!isSpraying }, geometry: { type: 'Point', coordinates: lonLat } }],
      });
    }
    const trailSrc = map.getSource('drone-trail');
    if (trailSrc && trailCoords?.length) {
      trailSrc.setData({
        type: 'FeatureCollection',
        features: trailCoords.map((c) => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [c.lon, c.lat] } })),
      });
    }
  }

  function bindEvents() {
    document.getElementById('toggle-ortho').addEventListener('change', (e) => {
      if (map?.getLayer('local-ortho-layer')) {
        map.setLayoutProperty('local-ortho-layer', 'visibility', e.target.checked ? 'visible' : 'none');
      }
    });

    const toggleOrthoBoundary = document.getElementById('toggle-ortho-boundary');
    if (toggleOrthoBoundary) {
      toggleOrthoBoundary.addEventListener('change', (e) => {
        const vis = e.target.checked ? 'visible' : 'none';
        ['garden-boundary-fill', 'garden-boundary-line', 'empty-patch-fill', 'empty-patch-line'].forEach((id) => {
          if (map?.getLayer(id)) map.setLayoutProperty(id, 'visibility', vis);
        });
      });
    }

    document.getElementById('basemap-select').addEventListener('change', (e) => {
      const cfg = BASEMAPS[e.target.value];
      if (!map || !cfg) return;
      const src = map.getSource('basemap-tiles');
      if (src && typeof src.setTiles === 'function') {
        src.setTiles(cfg.tiles);
      }
    });

    document.getElementById('toggle-transparent-black').addEventListener('change', (e) => {
      removeBlackBorder = e.target.checked;
      if (!map || !resolvedPmtilesUrl || !map.getSource('local-ortho-source')) return;
      const vis = map.getLayoutProperty('local-ortho-layer', 'visibility') || 'visible';
      map.removeLayer('local-ortho-layer');
      map.removeSource('local-ortho-source');
      map.addSource('local-ortho-source', { type: 'raster', url: `pmtiles://${resolvedPmtilesUrl}`, tileSize: 256 });
      map.addLayer({ id: 'local-ortho-layer', type: 'raster', source: 'local-ortho-source' });
      map.setLayoutProperty('local-ortho-layer', 'visibility', vis);
      applyPaintSettings();
    });

    document.getElementById('slider-opacity').addEventListener('input', (e) => {
      document.getElementById('label-opacity').innerText = `${e.target.value}%`;
      applyPaintSettings();
    });
    document.getElementById('slider-bright').addEventListener('input', (e) => {
      document.getElementById('label-bright').innerText = `+${e.target.value}%`;
      applyPaintSettings();
    });
    document.getElementById('slider-contrast').addEventListener('input', (e) => {
      document.getElementById('label-contrast').innerText = `+${e.target.value}%`;
      applyPaintSettings();
    });
  }

  function setFootprint(boundsWgs84) {
    pendingFootprint = boundsWgs84;
    if (map && map.isStyleLoaded()) addFootprintLayer(boundsWgs84);
  }

  function recenter() {
    if (map && orthoBounds) {
      map.fitBounds(orthoBounds, { padding: 40, duration: 900 });
    }
  }

  function resize() {
    if (map) map.resize();
  }

  return { init, recenter, resize, setFootprint, updateDroneOverlay };
})();

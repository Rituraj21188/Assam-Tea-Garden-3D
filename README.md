# Assam Tea Garden — 3D Point Cloud & Ortho GIS Digital Twin

Interactive dual-engine web viewer (3D Point Cloud + Geo-referenced Orthomosaic GIS) built on top of `Rituraj21188/DEM0` and `Rituraj21188/Urban_Planning`, enhanced for Assam tea plantation drone/LiDAR surveys.

## Features
- **3D Point Cloud Engine (Three.js + Custom GLSL Shaders + `@loaders.gl/las`)**:
  - **4 Color Modes**: True RGB, ASPRS Classification (Ground, Tea Bushes, Shade Trees, Structures), Elevation (m ASL), and Canopy Height (m HAG).
  - **Live GPU Classification Filter**: Toggle Ground (`2`), Tea Bushes (`3`), Shade Trees (`5`), Structures (`6`), and Unclassified (`1`) with quick presets (`All`, `Tea`, `Trees`) and live point counts.
  - **Live GPU Elevation Filter**: Dual-handle range slider supporting both **Absolute Elevation (m ASL)** and **Height Above Ground (m HAG)**.
  - **Lossless WebGL Precision**: Centered metric coordinates in LAS 1.2 Point Format 2/3 preserve sub-millimeter quality without Float32 UTM striping, with automatic `< 45 MB` chunking if `.laz` exceeds 88 MB.
  - **DEM0 Controls & Upgrades**: Point size slider, Auto-Rotate, Background switcher (Dark/Night/Slate/Light), Render Density (`100%` / `50%` / `25%`), Camera Presets (`3D Oblique`, `Top-Down`, `Side Slice`), plus drag-and-drop for local `.laz` / `.las` / `.ply`.
- **Ortho GIS Engine (MapLibre GL JS + PMTiles)**:
  - Streams compressed WebP `.pmtiles` orthomosaic tiles with transparent alpha borders.
  - Basemap switcher (Satellite Imagery, OpenStreetMap, Carto Dark), Opacity, Brightness, Contrast, and Trim Black Border controls.

## Kaggle Processing Workflow (`kaggle/Assam_Tea_Garden_Processing_and_Export.ipynb`)
1. Open [your Kaggle notebook](https://www.kaggle.com/code/riturajgogoi2188/gpu45321/edit) and import `kaggle/Assam_Tea_Garden_Processing_and_Export.ipynb`.
2. Ensure **Internet** is enabled in Kaggle Notebook Settings.
3. *(Optional)* Add a Kaggle Secret named `GITHUB_TOKEN` (GitHub PAT with `repo` scope) to auto-push `data/` directly from Kaggle to GitHub.
4. Click **Run All** — the notebook:
   - Downloads your raw `.laz` (`151kSYj2vsZQw7npyM3U912cPQ3_LnDLJ`) and raw orthomosaic (`1YAbqmYzbbABITL-LVX5f7i2fgk9oc81b`) directly from Google Drive.
   - Re-classifies Ground (`2`), Tea Bushes (`3`), Shade Trees (`5`), and Structures (`6`) using DTM Height Above Ground + Excess Green Index (`ExG`) + vertical canopy continuity.
   - Displays visual verification plots (RGB vs Classification vs Cross-Section Slice).
   - Exports lossless compressed `Tea_Garden_Compressed.laz` + `Tea_Garden_Ortho.pmtiles` + `cloud_manifest.json` (all `< 95 MB` for GitHub) and pushes to `data/` (or creates `tea_garden_web_data.zip`).
5. Push this repository to GitHub and enable **Settings → Pages → Deploy from `main` branch**.

## Local Preview
```bash
python -m http.server 8000
```
Open `http://localhost:8000` in your browser (note: a local server is required for `fetch` / PMTiles HTTP range requests).

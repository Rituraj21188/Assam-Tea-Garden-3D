# Assam Tea Garden — 3D Point Cloud & Ortho GIS Digital Twin

Interactive dual-engine web viewer (3D Point Cloud + Geo-referenced Orthomosaic GIS) enhanced for Assam tea plantation drone/LiDAR surveys.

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

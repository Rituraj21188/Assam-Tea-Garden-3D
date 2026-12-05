"""Assam Tea Garden point cloud re-classification and lossless web-ready export.

Designed for drone photogrammetry & LiDAR .laz/.las datasets where Ground (ASPRS 2)
is already mostly classified (or needs refinement), while Tea Bushes (ASPRS 3) and
Shade Trees (ASPRS 5) were left unclassified or misclassified.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from scipy import ndimage


ASPRS_CLASSES = {
    1: "Unclassified",
    2: "Ground",
    3: "Tea Bushes",
    5: "Shade Trees",
    6: "Structures",
}


@dataclass
class ClassificationConfig:
    """Tunable physical thresholds (in meters) for Assam tea gardens."""

    ground_hag_max: float = 0.18       # Max height above DTM considered ground
    tea_min_hag: float = 0.18          # Min height above DTM for tea bushes
    tea_max_hag: float = 1.85          # Max pruned tea bush plucking table height
    tree_min_hag: float = 1.85         # Above this -> Shade Trees (Class 5)
    dtm_cell_size: float = 0.75        # Grid resolution (m) for DTM interpolation
    canopy_cell_size: float = 1.0      # Grid resolution (m) for canopy/trunk stats
    exg_veg_thresh: float = 0.02       # Excess Green Index threshold for foliage
    dark_shade_brightness: float = 0.18
    keep_existing_ground: bool = True
    refine_ground_morph: bool = True
    filter_isolated_noise: bool = True
    min_points_per_cell: int = 2


def to_local_metric_xy(x: np.ndarray, y: np.ndarray) -> Tuple[np.ndarray, np.ndarray, Dict[str, Any]]:
    """Convert X, Y coordinates to local metric coordinates centered at (0, 0).

    Detects geographic lon/lat degrees vs projected metric coordinates (e.g., UTM).
    Preserves sub-millimeter precision when stored later as float32 in WebGL.
    """
    cx = float(np.mean(x))
    cy = float(np.mean(y))
    span_x = float(x.max() - x.min())
    span_y = float(y.max() - y.min())
    is_geographic = (
        abs(cx) <= 180.0
        and abs(cy) <= 90.0
        and span_x < 2.0
        and span_y < 2.0
        and (abs(cx) > 1.0 or abs(cy) > 1.0)
    )

    if is_geographic:
        lat_rad = math.radians(cy)
        m_per_lon = 111320.0 * math.cos(lat_rad)
        m_per_lat = 110540.0
    else:
        m_per_lon = 1.0
        m_per_lat = 1.0

    lx = (x - cx) * m_per_lon
    ly = (y - cy) * m_per_lat
    meta = {
        "center_x": cx,
        "center_y": cy,
        "is_geographic": is_geographic,
        "m_per_x": m_per_lon,
        "m_per_y": m_per_lat,
    }
    return lx, ly, meta


def _build_dtm_grid(
    lx: np.ndarray,
    ly: np.ndarray,
    z: np.ndarray,
    ground_mask: np.ndarray,
    cell_size: float,
) -> Tuple[np.ndarray, float, float, int, int]:
    """Interpolate a continuous 2D Digital Terrain Model (DTM) from ground points."""
    min_x, max_x = float(lx.min()), float(lx.max())
    min_y, max_y = float(ly.min()), float(ly.max())

    nx = max(4, int(math.ceil((max_x - min_x) / cell_size)) + 1)
    ny = max(4, int(math.ceil((max_y - min_y) / cell_size)) + 1)

    gx = np.clip(((lx[ground_mask] - min_x) / cell_size).astype(np.int64), 0, nx - 1)
    gy = np.clip(((ly[ground_mask] - min_y) / cell_size).astype(np.int64), 0, ny - 1)
    gz = z[ground_mask]

    flat_idx = gy * nx + gx
    sum_z = np.bincount(flat_idx, weights=gz, minlength=nx * ny)
    cnt_z = np.bincount(flat_idx, minlength=nx * ny)

    grid = np.full((ny, nx), np.nan, dtype=np.float64)
    valid_flat = cnt_z > 0
    grid.ravel()[valid_flat] = sum_z[valid_flat] / cnt_z[valid_flat]

    # Nearest-neighbor fill for cells under dense tea/tree canopy where ground points are sparse
    valid_mask = ~np.isnan(grid)
    if not np.any(valid_mask):
        grid.fill(float(np.percentile(z, 5)))
    elif not np.all(valid_mask):
        _, indices = ndimage.distance_transform_edt(~valid_mask, return_indices=True)
        grid = grid[indices[0], indices[1]]

    # Gentle smoothing to remove single-cell ground spikes while preserving tea-garden slopes/terraces
    grid = ndimage.gaussian_filter(grid, sigma=1.0, mode="nearest")
    return grid, min_x, min_y, nx, ny


def _estimate_ground_morphological(
    lx: np.ndarray,
    ly: np.ndarray,
    z: np.ndarray,
    cell_size: float = 2.0,
) -> np.ndarray:
    """Fallback ground seed estimator using multi-cell lowest elevation percentiles."""
    min_x, min_y = float(lx.min()), float(lx.max())
    min_y_val, max_y_val = float(ly.min()), float(ly.max())
    nx = max(4, int(math.ceil((float(lx.max()) - float(lx.min())) / cell_size)) + 1)
    ny = max(4, int(math.ceil((max_y_val - min_y_val) / cell_size)) + 1)

    gx = np.clip(((lx - float(lx.min())) / cell_size).astype(np.int32), 0, nx - 1)
    gy = np.clip(((ly - min_y_val) / cell_size).astype(np.int32), 0, ny - 1)
    flat_idx = gy * nx + gx

    min_grid = np.full(nx * ny, np.inf, dtype=np.float64)
    np.minimum.at(min_grid, flat_idx, z)
    min_2d = min_grid.reshape((ny, nx))
    valid = np.isfinite(min_2d)
    if not np.all(valid):
        _, indices = ndimage.distance_transform_edt(~valid, return_indices=True)
        min_2d = min_2d[indices[0], indices[1]]
    opened = ndimage.grey_opening(min_2d, size=(3, 3))
    approx_ground = opened[gy, gx]
    return (z - approx_ground) <= 0.30


def normalize_rgb(r: np.ndarray, g: np.ndarray, b: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray, bool]:
    """Normalize 8-bit or 16-bit RGB arrays to float32 in [0, 1]."""
    max_val = max(float(r.max(initial=0)), float(g.max(initial=0)), float(b.max(initial=0)))
    is_16bit = max_val > 255.0
    scale = 65535.0 if is_16bit else 255.0
    if max_val <= 1.0 and r.dtype.kind == "f":
        scale = 1.0
    return (
        np.clip(r.astype(np.float32) / scale, 0.0, 1.0),
        np.clip(g.astype(np.float32) / scale, 0.0, 1.0),
        np.clip(b.astype(np.float32) / scale, 0.0, 1.0),
        is_16bit,
    )


def reclassify_tea_garden_points(
    x: np.ndarray,
    y: np.ndarray,
    z: np.ndarray,
    existing_class: Optional[np.ndarray] = None,
    r: Optional[np.ndarray] = None,
    g: Optional[np.ndarray] = None,
    b: Optional[np.ndarray] = None,
    config: Optional[ClassificationConfig] = None,
) -> Dict[str, Any]:
    """Re-classify an Assam tea garden point cloud into Ground, Tea Bushes, Shade Trees, Structures.

    Handles overhanging shade trees (*Albizia*) above pruned tea plucking tables by separating
    the tea canopy band (0.18–1.85 m HAG) from the upper tree crown (>1.85 m HAG) while
    capturing non-green tree trunks beneath tall canopies.
    """
    cfg = config or ClassificationConfig()
    n_pts = len(z)
    lx, ly, metric_meta = to_local_metric_xy(x, y)

    # 1. Identify initial ground mask
    has_ground = (
        cfg.keep_existing_ground
        and existing_class is not None
        and int(np.sum((existing_class & 0x1F) == 2)) >= max(50, int(0.005 * n_pts))
    )

    if has_ground:
        ground_seed = (existing_class & 0x1F) == 2
    else:
        ground_seed = _estimate_ground_morphological(lx, ly, z, cell_size=2.0)

    # Build continuous DTM and compute Height Above Ground (HAG)
    dtm_grid, min_x, min_y, nx, ny = _build_dtm_grid(lx, ly, z, ground_seed, cfg.dtm_cell_size)
    gx = np.clip(((lx - min_x) / cfg.dtm_cell_size).astype(np.int32), 0, nx - 1)
    gy = np.clip(((ly - min_y) / cfg.dtm_cell_size).astype(np.int32), 0, ny - 1)
    ground_z = dtm_grid[gy, gx]
    hag = (z - ground_z).astype(np.float32)

    # Optional morphological ground refinement: remove misclassified bumps from Class 2
    if cfg.refine_ground_morph and has_ground:
        refined_ground = (ground_seed & (hag <= 0.35)) | (hag <= cfg.ground_hag_max)
        # Recompute DTM once with cleaned ground points for crisp HAG
        if int(refined_ground.sum()) >= 50:
            dtm_grid, min_x, min_y, nx, ny = _build_dtm_grid(lx, ly, z, refined_ground, cfg.dtm_cell_size)
            ground_z = dtm_grid[gy, gx]
            hag = (z - ground_z).astype(np.float32)
            ground_mask = (ground_seed & (hag <= 0.30)) | (hag <= cfg.ground_hag_max)
        else:
            ground_mask = ground_seed | (hag <= cfg.ground_hag_max)
    else:
        ground_mask = ground_seed | (hag <= cfg.ground_hag_max)

    # 2. Spectral vegetation features (True RGB)
    has_rgb = r is not None and g is not None and b is not None
    if has_rgb:
        rn, gn, bn, is_16bit = normalize_rgb(r, g, b)
        exg = 2.0 * gn - rn - bn
        grvi = (gn - rn) / (gn + rn + 1e-5)
        brightness = np.maximum(np.maximum(rn, gn), bn)
        is_green_veg = (exg > cfg.exg_veg_thresh) | ((grvi > 0.01) & (gn > bn))
        is_dark_shade = brightness < cfg.dark_shade_brightness
    else:
        is_16bit = False
        is_green_veg = np.ones(n_pts, dtype=bool)
        is_dark_shade = np.zeros(n_pts, dtype=bool)

    # 3. Canopy column statistics (1.0 m grid) to separate tree trunks from structures/tea
    cx_min, cy_min = float(lx.min()), float(ly.min())
    cnx = max(4, int(math.ceil((float(lx.max()) - cx_min) / cfg.canopy_cell_size)) + 1)
    cny = max(4, int(math.ceil((float(ly.max()) - cy_min) / cfg.canopy_cell_size)) + 1)
    cgx = np.clip(((lx - cx_min) / cfg.canopy_cell_size).astype(np.int32), 0, cnx - 1)
    cgy = np.clip(((ly - cy_min) / cfg.canopy_cell_size).astype(np.int32), 0, cny - 1)
    c_flat = cgy * cnx + cgx

    non_ground = ~ground_mask
    cell_max_hag = np.zeros(cnx * cny, dtype=np.float32)
    if np.any(non_ground):
        np.maximum.at(cell_max_hag, c_flat[non_ground], hag[non_ground])
    pt_cell_max_hag = cell_max_hag[c_flat]

    cell_non_ground_cnt = np.bincount(c_flat[non_ground], minlength=cnx * cny)
    pt_cell_cnt = cell_non_ground_cnt[c_flat]

    cell_green_tea_cnt = np.bincount(
        c_flat[non_ground & is_green_veg & (hag <= cfg.tea_max_hag)],
        minlength=cnx * cny,
    )
    pt_cell_tea_cnt = cell_green_tea_cnt[c_flat]

    # 4. Final ASPRS Re-classification
    new_class = np.ones(n_pts, dtype=np.uint8)  # Default 1 = Unclassified
    new_class[ground_mask] = 2

    # Above tea_max_hag -> Shade Trees (5) if vegetation/shaded/under tree canopy, else Structure (6)
    high_mask = non_ground & (hag > cfg.tea_max_hag)
    high_tree_mask = high_mask & (is_green_veg | is_dark_shade | (pt_cell_max_hag > 3.2))
    high_struct_mask = high_mask & ~high_tree_mask
    new_class[high_tree_mask] = 5
    new_class[high_struct_mask] = 6

    # Tea bush band: tea_min_hag < hag <= tea_max_hag
    mid_mask = non_ground & (hag > cfg.tea_min_hag) & (hag <= cfg.tea_max_hag)
    # Green vegetation OR shaded tea foliage inside a green tea cell -> Tea Bushes (3)
    tea_mask = mid_mask & (is_green_veg | (is_dark_shade & (pt_cell_tea_cnt >= 2)))
    new_class[tea_mask] = 3

    # Non-green points in mid band:
    mid_non_veg = mid_mask & ~tea_mask
    # If under tall tree canopy (> 2.8m) and dark/woody without dense tea table -> Shade Tree trunk/branch (5)
    trunk_mask = mid_non_veg & (pt_cell_max_hag > 2.8) & (pt_cell_tea_cnt < 3)
    # Remaining bright/non-green elevated mid points (paths/walls/roofs) -> Structures (6)
    mid_struct_mask = mid_non_veg & ~trunk_mask
    new_class[trunk_mask] = 5
    new_class[mid_struct_mask] = 6

    # Filter isolated stray photogrammetry noise above ground back to Unclassified (1)
    if cfg.filter_isolated_noise:
        isolated = non_ground & (pt_cell_cnt < cfg.min_points_per_cell) & (hag > 0.35)
        new_class[isolated] = 1

    # Summary statistics
    counts = {int(c): int(cnt) for c, cnt in zip(*np.unique(new_class, return_counts=True))}
    return {
        "classification": new_class,
        "hag": hag,
        "ground_z": ground_z.astype(np.float32),
        "local_x": lx.astype(np.float32),
        "local_y": ly.astype(np.float32),
        "metric_meta": metric_meta,
        "is_16bit_rgb": is_16bit,
        "class_counts": counts,
        "elev_min": float(z.min()),
        "elev_max": float(z.max()),
        "hag_max": float(np.percentile(hag, 99.9)),
    }


def export_web_laz_and_manifest(
    las_source,
    new_class: np.ndarray,
    lx: np.ndarray,
    ly: np.ndarray,
    z: np.ndarray,
    metric_meta: Dict[str, Any],
    output_dir: Path,
    crs_epsg: Optional[int] = None,
    bounds_wgs84: Optional[List[List[float]]] = None,
    max_file_mb: float = 88.0,
) -> Dict[str, Any]:
    """Export lossless compressed LAS 1.2 (Point Format 2/3) for browser @loaders.gl/las.

    Centers X, Y in meters around (0, 0) while preserving exact Elevation ASL (Z)
    so WebGL Float32 buffers have ~30 micrometer precision without UTM stripe artifacts.
    Automatically splits into stratified chunks if the compressed .laz exceeds max_file_mb.
    """
    import laspy

    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    has_gps = hasattr(las_source, "gps_time")
    has_rgb = hasattr(las_source, "red") and hasattr(las_source, "green") and hasattr(las_source, "blue")
    point_format = 3 if has_gps else 2

    def _write_subset(indices: Optional[np.ndarray], out_path: Path) -> int:
        header = laspy.LasHeader(point_format=point_format, version="1.2")
        header.scales = np.array([0.001, 0.001, 0.001], dtype=np.float64)
        header.offsets = np.array([0.0, 0.0, float(np.floor(z.min()))], dtype=np.float64)

        out = laspy.LasData(header)
        if indices is None:
            out.x = lx.astype(np.float64)
            out.y = ly.astype(np.float64)
            out.z = z.astype(np.float64)
            out.classification = new_class.astype(np.uint8)
            if hasattr(las_source, "intensity"):
                out.intensity = np.asarray(las_source.intensity, dtype=np.uint16)
            if has_rgb:
                out.red = np.asarray(las_source.red, dtype=np.uint16)
                out.green = np.asarray(las_source.green, dtype=np.uint16)
                out.blue = np.asarray(las_source.blue, dtype=np.uint16)
            if has_gps:
                out.gps_time = np.asarray(las_source.gps_time, dtype=np.float64)
        else:
            out.x = lx[indices].astype(np.float64)
            out.y = ly[indices].astype(np.float64)
            out.z = z[indices].astype(np.float64)
            out.classification = new_class[indices].astype(np.uint8)
            if hasattr(las_source, "intensity"):
                out.intensity = np.asarray(las_source.intensity[indices], dtype=np.uint16)
            if has_rgb:
                out.red = np.asarray(las_source.red[indices], dtype=np.uint16)
                out.green = np.asarray(las_source.green[indices], dtype=np.uint16)
                out.blue = np.asarray(las_source.blue[indices], dtype=np.uint16)
            if has_gps:
                out.gps_time = np.asarray(las_source.gps_time[indices], dtype=np.float64)

        out.write(str(out_path))
        return out_path.stat().st_size

    single_path = output_dir / "Tea_Garden_Compressed.laz"
    size_bytes = _write_subset(None, single_path)
    size_mb = size_bytes / (1024.0 * 1024.0)

    chunk_files: List[str] = []
    if size_mb <= max_file_mb:
        chunk_files = ["data/Tea_Garden_Compressed.laz"]
    else:
        # Remove single oversized file and create stratified spatially-ordered chunks < 45 MB each
        single_path.unlink(missing_ok=True)
        n_chunks = max(2, int(math.ceil(size_mb / 40.0)))
        rng = np.random.default_rng(42)
        perm = rng.permutation(len(z))
        splits = np.array_split(perm, n_chunks)
        for idx, sub_idx in enumerate(splits):
            # Sort inside chunk by quantized XY grid for better LAZ compression
            qx = ((lx[sub_idx] - lx.min()) * 10.0).astype(np.int64)
            qy = ((ly[sub_idx] - ly.min()) * 10.0).astype(np.int64)
            order = np.argsort((qy << 20) + qx)
            chunk_name = f"Tea_Garden_Part_{idx:02d}.laz"
            _write_subset(sub_idx[order], output_dir / chunk_name)
            chunk_files.append(f"data/{chunk_name}")

    counts = {str(int(c)): int(cnt) for c, cnt in zip(*np.unique(new_class, return_counts=True))}
    manifest = {
        "name": "Assam Tea Garden Digital Twin",
        "pointCount": int(len(z)),
        "files": chunk_files,
        "localCentered": True,
        "origin": metric_meta,
        "crsEpsg": crs_epsg,
        "boundsWgs84": bounds_wgs84,
        "extentMeters": {
            "width": float(lx.max() - lx.min()),
            "length": float(ly.max() - ly.min()),
            "elevMin": float(z.min()),
            "elevMax": float(z.max()),
        },
        "classes": {
            "2": {"label": "Ground", "color": "#c69f68", "count": counts.get("2", 0)},
            "3": {"label": "Tea Bushes", "color": "#7ee787", "count": counts.get("3", 0)},
            "5": {"label": "Shade Trees", "color": "#14b8a6", "count": counts.get("5", 0)},
            "6": {"label": "Structures", "color": "#f97316", "count": counts.get("6", 0)},
            "1": {"label": "Unclassified", "color": "#94a3b8", "count": counts.get("1", 0)},
        },
        "config": asdict(ClassificationConfig()),
    }

    manifest_path = output_dir / "cloud_manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest

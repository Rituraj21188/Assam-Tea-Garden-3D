"""Convert an uncompressed drone GeoTIFF orthomosaic into a compressed WebP PMTiles archive.

Designed for GitHub Pages + MapLibre GL JS:
- Reprojects via rasterio WarpedVRT to EPSG:3857 without high RAM usage.
- Preserves alpha transparency (strips nodata/black borders cleanly into RGBA WebP).
- Targets < 75 MB (well below GitHub's 100 MB limit) while keeping crisp drone GSD.
"""

from __future__ import annotations

import io
import math
from pathlib import Path
from typing import Dict, Any, Tuple

import numpy as np
from PIL import Image


def _auto_max_zoom(bounds_wgs84: Tuple[float, float, float, float], pixel_size_m: float, cap_zoom: int = 21) -> int:
    """Estimate appropriate Web Mercator max zoom from orthomosaic ground sampling distance."""
    mid_lat = 0.5 * (bounds_wgs84[1] + bounds_wgs84[3])
    # Ground resolution at zoom 0 at given latitude (256px tile)
    res_z0 = 156543.03392 * math.cos(math.radians(mid_lat))
    zoom = int(round(math.log2(max(res_z0 / max(pixel_size_m, 0.01), 1.0))))
    return max(14, min(cap_zoom, zoom))


def build_ortho_pmtiles(
    tif_path: str | Path,
    out_pmtiles: str | Path,
    min_zoom: int = 13,
    max_zoom: int | None = None,
    webp_quality: int = 86,
    black_border_thresh: int = 8,
    target_max_mb: float = 75.0,
) -> Dict[str, Any]:
    """Tile a GeoTIFF orthomosaic into a WebP PMTiles v3 archive."""
    import mercantile
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.transform import from_bounds
    from rasterio.vrt import WarpedVRT
    from rasterio.warp import transform_bounds
    from pmtiles.tile import Compression, TileType, zxy_to_tileid
    from pmtiles.writer import Writer

    tif_path = Path(tif_path)
    out_pmtiles = Path(out_pmtiles)
    out_pmtiles.parent.mkdir(parents=True, exist_ok=True)

    with rasterio.open(tif_path) as src:
        wgs84_bounds = transform_bounds(src.crs, "EPSG:4326", *src.bounds, densify_pts=21)
        min_lon, min_lat, max_lon, max_lat = wgs84_bounds

        # Estimate metric pixel size from EPSG:3857 bounds
        merc_bounds = transform_bounds(src.crs, "EPSG:3857", *src.bounds, densify_pts=21)
        gsd_m = max(
            (merc_bounds[2] - merc_bounds[0]) / max(src.width, 1),
            (merc_bounds[3] - merc_bounds[1]) / max(src.height, 1),
        )
        resolved_max_zoom = max_zoom or _auto_max_zoom(wgs84_bounds, gsd_m, cap_zoom=21)

        # Adapt max zoom if tile count would blow past target_max_mb
        while resolved_max_zoom > min_zoom + 2:
            tiles_at_max = list(mercantile.tiles(min_lon, min_lat, max_lon, max_lat, [resolved_max_zoom]))
            # Rough estimate ~18 KB per WebP tile * 1.33 pyramid overhead
            est_mb = (len(tiles_at_max) * 18.0 * 1.33) / 1024.0
            if est_mb <= target_max_mb:
                break
            resolved_max_zoom -= 1

        # Build WarpedVRT in EPSG:3857
        vrt_options = {
            "crs": "EPSG:3857",
            "resampling": Resampling.bilinear,
            "add_alpha": src.count < 4,
        }
        with WarpedVRT(src, **vrt_options) as vrt:
            zooms = list(range(min_zoom, resolved_max_zoom + 1))
            all_tiles = []
            for z in zooms:
                for t in mercantile.tiles(min_lon, min_lat, max_lon, max_lat, [z]):
                    all_tiles.append((zxy_to_tileid(t.z, t.x, t.y), t))
            all_tiles.sort(key=lambda item: item[0])

            written_tiles = 0
            with open(out_pmtiles, "wb") as f:
                writer = Writer(f)
                for tile_id, t in all_tiles:
                    tb = mercantile.xy_bounds(t)
                    dst_transform = from_bounds(tb.left, tb.bottom, tb.right, tb.top, 256, 256)
                    window = vrt.window(tb.left, tb.bottom, tb.right, tb.top)

                    data = vrt.read(
                        indexes=[1, 2, 3, 4] if vrt.count >= 4 else [1, 2, 3],
                        window=window,
                        out_shape=(4 if vrt.count >= 4 else 3, 256, 256),
                        boundless=True,
                        fill_value=0,
                        resampling=Resampling.bilinear,
                    )

                    rgb = np.transpose(data[:3], (1, 2, 0)).astype(np.uint8)
                    if data.shape[0] >= 4:
                        alpha = data[3].astype(np.uint8)
                    else:
                        alpha = np.where(np.any(rgb > black_border_thresh, axis=2), 255, 0).astype(np.uint8)

                    # Clean near-black nodata fringe
                    near_black = (
                        (rgb[:, :, 0] <= black_border_thresh)
                        & (rgb[:, :, 1] <= black_border_thresh)
                        & (rgb[:, :, 2] <= black_border_thresh)
                    )
                    alpha = np.where(near_black, 0, alpha)

                    if not np.any(alpha > 0):
                        continue

                    rgba = np.dstack([rgb, alpha])
                    img = Image.fromarray(rgba, mode="RGBA")
                    buf = io.BytesIO()
                    img.save(buf, format="WEBP", quality=webp_quality, method=4)
                    writer.write_tile(tile_id, buf.getvalue())
                    written_tiles += 1

                center_lon = 0.5 * (min_lon + max_lon)
                center_lat = 0.5 * (min_lat + max_lat)
                center_zoom = min(resolved_max_zoom, max(min_zoom, resolved_max_zoom - 2))
                writer.finalize(
                    header={
                        "tile_type": TileType.WEBP,
                        "tile_compression": Compression.NONE,
                        "min_zoom": min_zoom,
                        "max_zoom": resolved_max_zoom,
                        "min_lon_e7": int(round(min_lon * 1e7)),
                        "min_lat_e7": int(round(min_lat * 1e7)),
                        "max_lon_e7": int(round(max_lon * 1e7)),
                        "max_lat_e7": int(round(max_lat * 1e7)),
                        "center_zoom": center_zoom,
                        "center_lon_e7": int(round(center_lon * 1e7)),
                        "center_lat_e7": int(round(center_lat * 1e7)),
                    },
                    metadata={
                        "name": "Assam Tea Garden Orthomosaic",
                        "format": "webp",
                        "type": "overlay",
                    },
                )

    size_mb = out_pmtiles.stat().st_size / (1024.0 * 1024.0)
    return {
        "pmtiles_path": str(out_pmtiles),
        "size_mb": round(size_mb, 2),
        "tiles_written": written_tiles,
        "min_zoom": min_zoom,
        "max_zoom": resolved_max_zoom,
        "gsd_meters": round(gsd_m, 4),
        "bounds_wgs84": [[min_lon, min_lat], [max_lon, max_lat]],
    }

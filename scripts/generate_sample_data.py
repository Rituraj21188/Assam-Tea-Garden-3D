"""Generate a synthetic Assam Tea Garden point cloud, verify re-classification, and write a sample LAS 1.2 file."""

from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

from reclassify_tea_garden import ClassificationConfig, reclassify_tea_garden_points


def write_las_12_pdrf2(
    path: Path,
    x: np.ndarray,
    y: np.ndarray,
    z: np.ndarray,
    classification: np.ndarray,
    r16: np.ndarray,
    g16: np.ndarray,
    b16: np.ndarray,
) -> None:
    """Write a standards-compliant LAS 1.2 Point Format 2 binary file using pure Python/NumPy."""
    n = len(x)
    scale = 0.001
    ox, oy, oz = 0.0, 0.0, float(np.floor(z.min()))

    header = bytearray(227)
    header[0:4] = b"LASF"
    struct.pack_into("<BB", header, 24, 1, 2)  # Version 1.2
    struct.pack_into("<32s32s", header, 26, b"TeaGardenSample", b"PythonNumPy")
    struct.pack_into("<HH", header, 90, 1, 2026)
    struct.pack_into("<HII", header, 94, 227, 227, 0)  # HeaderSize=227, Offset=227, VLRs=0
    struct.pack_into("<BH", header, 104, 2, 26)  # Format 2, 26 bytes/point
    struct.pack_into("<I5I", header, 107, n, n, 0, 0, 0, 0)
    struct.pack_into("<3d3d", header, 131, scale, scale, scale, ox, oy, oz)
    struct.pack_into(
        "<6d",
        header,
        179,
        float(x.max()), float(x.min()),
        float(y.max()), float(y.min()),
        float(z.max()), float(z.min()),
    )

    dt = np.dtype([
        ("x", "<i4"), ("y", "<i4"), ("z", "<i4"),
        ("intensity", "<u2"), ("flags", "u1"), ("cls", "u1"),
        ("scan_angle", "i1"), ("user_data", "u1"), ("pt_src", "<u2"),
        ("r", "<u2"), ("g", "<u2"), ("b", "<u2"),
    ])
    records = np.empty(n, dtype=dt)
    records["x"] = np.round((x - ox) / scale).astype(np.int32)
    records["y"] = np.round((y - oy) / scale).astype(np.int32)
    records["z"] = np.round((z - oz) / scale).astype(np.int32)
    records["intensity"] = 12000
    records["flags"] = 0x09
    records["cls"] = classification.astype(np.uint8)
    records["scan_angle"] = 0
    records["user_data"] = 0
    records["pt_src"] = 1
    records["r"] = r16.astype(np.uint16)
    records["g"] = g16.astype(np.uint16)
    records["b"] = b16.astype(np.uint16)

    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as f:
        f.write(header)
        records.tofile(f)


def main() -> None:
    rng = np.random.default_rng(42)

    # 1. Ground terrain (120m x 90m gentle Assam hillside at ~105m ASL)
    n_ground = 12000
    gx = rng.uniform(-60, 60, n_ground)
    gy = rng.uniform(-45, 45, n_ground)
    terrain_z = lambda px, py: 105.0 + 0.045 * px + 0.8 * np.sin(py / 18.0)
    gz = terrain_z(gx, gy) + rng.normal(0, 0.03, n_ground)
    gr = rng.uniform(0.38, 0.52, n_ground)
    gg = rng.uniform(0.28, 0.38, n_ground)
    gb = rng.uniform(0.18, 0.25, n_ground)
    g_truth = np.full(n_ground, 2, dtype=np.uint8)

    # 2. Pruned Assam Tea Bush rows (HAG 0.55m - 1.15m, lush green)
    n_tea = 18000
    row_centers = np.linspace(-38, 38, 22)
    tx = rng.uniform(-54, 54, n_tea)
    ty = rng.choice(row_centers, size=n_tea) + rng.normal(0, 0.52, n_tea)
    # Exclude central inspection path
    keep_tea = np.abs(tx) > 2.2
    tx, ty = tx[keep_tea], ty[keep_tea]
    n_tea = len(tx)
    tz = terrain_z(tx, ty) + rng.uniform(0.55, 1.15, n_tea)
    tr = rng.uniform(0.12, 0.22, n_tea)
    tg = rng.uniform(0.45, 0.72, n_tea)
    tb = rng.uniform(0.10, 0.19, n_tea)
    t_truth = np.full(n_tea, 3, dtype=np.uint8)

    # 3. Shade Trees (Albizia crowns 4.5m - 12m HAG overhanging tea rows + trunks)
    tree_centers = [(-30, -18), (-12, 16), (16, -20), (28, 14), (-2, -2), (38, -8), (-36, 22)]
    sx_list, sy_list, sz_list, sr_list, sg_list, sb_list = [], [], [], [], [], []
    for cx, cy in tree_centers:
        n_crown = 1400
        theta = rng.uniform(0, 2 * np.pi, n_crown)
        rad = rng.uniform(0, 7.5, n_crown) ** 0.7 * 2.2
        px = cx + rad * np.cos(theta)
        py = cy + rad * np.sin(theta)
        pz = terrain_z(px, py) + rng.uniform(4.2, 11.5, n_crown) - 0.18 * rad
        sx_list.append(px); sy_list.append(py); sz_list.append(pz)
        sr_list.append(rng.uniform(0.08, 0.16, n_crown))
        sg_list.append(rng.uniform(0.32, 0.54, n_crown))
        sb_list.append(rng.uniform(0.10, 0.18, n_crown))

        # Trunk points (0.4m - 4.2m)
        n_trunk = 90
        pxt = cx + rng.normal(0, 0.22, n_trunk)
        pyt = cy + rng.normal(0, 0.22, n_trunk)
        pzt = terrain_z(pxt, pyt) + rng.uniform(0.4, 4.3, n_trunk)
        sx_list.append(pxt); sy_list.append(pyt); sz_list.append(pzt)
        sr_list.append(rng.uniform(0.30, 0.40, n_trunk))
        sg_list.append(rng.uniform(0.24, 0.30, n_trunk))
        sb_list.append(rng.uniform(0.18, 0.22, n_trunk))

    sx = np.concatenate(sx_list); sy = np.concatenate(sy_list); sz = np.concatenate(sz_list)
    sr = np.concatenate(sr_list); sg = np.concatenate(sg_list); sb = np.concatenate(sb_list)
    s_truth = np.full(len(sx), 5, dtype=np.uint8)

    # 4. Tea Shed / Structure (non-green tin roof at 2.6m - 3.4m HAG)
    n_roof = 900
    rx = rng.uniform(-52, -42, n_roof)
    ry = rng.uniform(-36, -28, n_roof)
    rz = terrain_z(rx, ry) + 2.8 + 0.08 * np.abs(ry + 32)
    rr = rng.uniform(0.65, 0.78, n_roof)
    rg = rng.uniform(0.22, 0.30, n_roof)
    rb = rng.uniform(0.20, 0.28, n_roof)
    r_truth = np.full(n_roof, 6, dtype=np.uint8)

    x = np.concatenate([gx, tx, sx, rx])
    y = np.concatenate([gy, ty, sy, ry])
    z = np.concatenate([gz, tz, sz, rz])
    r = np.concatenate([gr, tr, sr, rr])
    g = np.concatenate([gg, tg, sg, rg])
    b = np.concatenate([gb, tb, sb, rb])
    truth = np.concatenate([g_truth, t_truth, s_truth, r_truth])

    # Simulate broken input: only Ground (2) is classified; everything else is Unclassified (1)
    broken_input_cls = np.where(truth == 2, 2, 1).astype(np.uint8)

    result = reclassify_tea_garden_points(
        x, y, z,
        existing_class=broken_input_cls,
        r=(r * 65535).astype(np.uint16),
        g=(g * 65535).astype(np.uint16),
        b=(b * 65535).astype(np.uint16),
        config=ClassificationConfig(),
    )
    pred = result["classification"]

    acc = float(np.mean(pred == truth)) * 100.0
    print(f"Total points: {len(z):,}")
    print(f"Re-classification accuracy vs ground truth: {acc:.2f}%")
    print("Predicted class counts:", result["class_counts"])
    assert acc > 95.0, f"Expected >95% accuracy on synthetic tea garden, got {acc:.2f}%"

    out_dir = Path(__file__).resolve().parent.parent / "data"
    las_path = out_dir / "Tea_Garden_Sample.las"
    write_las_12_pdrf2(
        las_path,
        result["local_x"],
        result["local_y"],
        z,
        pred,
        (r * 65535).astype(np.uint16),
        (g * 65535).astype(np.uint16),
        (b * 65535).astype(np.uint16),
    )

    manifest = {
        "name": "Assam Tea Garden Sample (Replace via Kaggle Notebook)",
        "pointCount": int(len(z)),
        "files": ["data/Tea_Garden_Sample.las"],
        "orthoFile": "data/Tea_Garden_Ortho.pmtiles",
        "localCentered": True,
        "boundsWgs84": [[94.2090, 26.7490], [94.2110, 26.7510]],
        "extentMeters": {
            "width": float(x.max() - x.min()),
            "length": float(y.max() - y.min()),
            "elevMin": float(z.min()),
            "elevMax": float(z.max()),
        },
        "classes": {
            "2": {"label": "Ground", "color": "#c69f68", "count": result["class_counts"].get(2, 0)},
            "3": {"label": "Tea Bushes", "color": "#7ee787", "count": result["class_counts"].get(3, 0)},
            "5": {"label": "Shade Trees", "color": "#14b8a6", "count": result["class_counts"].get(5, 0)},
            "6": {"label": "Structures", "color": "#f97316", "count": result["class_counts"].get(6, 0)},
            "1": {"label": "Unclassified", "color": "#94a3b8", "count": result["class_counts"].get(1, 0)},
        },
    }
    (out_dir / "cloud_manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Wrote sample LAS ({las_path.stat().st_size / 1024:.1f} KB) and cloud_manifest.json")


if __name__ == "__main__":
    main()

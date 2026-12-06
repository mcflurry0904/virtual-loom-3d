"""2D coordinate transforms between slot pose, 4-point calibration, and screen pixels.

Coordinate convention:
- Workbed origin (0, 0) is top-left.
- +X points right, +Y points down (matching screen v).
- yaw_deg is clockwise-positive in the X-Y plane.
- 4 corners are ordered [TL(0,0), TR(W,0), BR(W,H), BL(0,H)].
"""

from __future__ import annotations

import math
from collections.abc import Sequence

from virtual_loom.schemas import CalibrationPoints, SlotPose


def pose_to_corners(
    center_mm: tuple[float, float],
    yaw_deg: float,
    width_mm: float,
    height_mm: float,
) -> list[list[float]]:
    """Compute [TL, TR, BR, BL] physical_mm corners from center, yaw_deg, and size."""
    cx, cy = center_mm
    hw = width_mm / 2.0
    hh = height_mm / 2.0
    rad = math.radians(yaw_deg)
    cos_r = math.cos(rad)
    sin_r = math.sin(rad)

    local_corners = [
        (-hw, -hh),  # TL
        (hw, -hh),   # TR
        (hw, hh),    # BR
        (-hw, hh),   # BL
    ]
    corners: list[list[float]] = []
    for dx, dy in local_corners:
        xw = cx + dx * cos_r - dy * sin_r
        yw = cy + dx * sin_r + dy * cos_r
        corners.append([round(xw, 6), round(yw, 6)])
    return corners


def corners_to_pose(
    physical_mm: Sequence[Sequence[float]],
) -> tuple[tuple[float, float], float, float, float]:
    """Recover ((cx, cy), yaw_deg, width_mm, height_mm) from [TL, TR, BR, BL] corners."""
    if len(physical_mm) != 4:
        raise ValueError(f"Expected 4 calibration corners, got {len(physical_mm)}")
    for pt in physical_mm:
        if len(pt) != 2:
            raise ValueError(f"Each corner must have 2 coordinates, got {len(pt)}")

    cx = sum(float(p[0]) for p in physical_mm) / 4.0
    cy = sum(float(p[1]) for p in physical_mm) / 4.0

    p0 = physical_mm[0]
    p1 = physical_mm[1]
    p3 = physical_mm[3]

    top_dx = float(p1[0]) - float(p0[0])
    top_dy = float(p1[1]) - float(p0[1])
    width_mm = math.hypot(top_dx, top_dy)
    yaw_deg = math.degrees(math.atan2(top_dy, top_dx))

    left_dx = float(p3[0]) - float(p0[0])
    left_dy = float(p3[1]) - float(p0[1])
    height_mm = math.hypot(left_dx, left_dy)

    return ((cx, cy), yaw_deg, width_mm, height_mm)


def build_calibration_points(
    pose: SlotPose,
    physical_size_mm: tuple[float, float, float],
    screen_resolution: tuple[int, int],
) -> CalibrationPoints:
    """Build CalibrationPoints from a SlotPose, physical size, and screen resolution."""
    res_w, res_h = screen_resolution
    pixel = [[0, 0], [res_w, 0], [res_w, res_h], [0, res_h]]
    physical_mm = pose_to_corners(
        pose.center_mm,
        pose.yaw_deg,
        physical_size_mm[0],
        physical_size_mm[1],
    )
    return CalibrationPoints(pixel=pixel, physical_mm=physical_mm)


def world_mm_to_pixel(
    pose: SlotPose,
    physical_size_mm: tuple[float, float, float],
    screen_resolution: tuple[int, int],
    x_mm: float,
    y_mm: float,
) -> tuple[int, int] | None:
    """Map world (x_mm, y_mm) to integer screen pixel (u, v), or None if outside."""
    cx, cy = pose.center_mm
    w = physical_size_mm[0]
    h = physical_size_mm[1]
    if w <= 0.0 or h <= 0.0:
        return None

    rx = x_mm - cx
    ry = y_mm - cy
    rad = math.radians(pose.yaw_deg)
    cos_r = math.cos(rad)
    sin_r = math.sin(rad)

    # Inverse rotation (-rad)
    local_x = rx * cos_r + ry * sin_r
    local_y = -rx * sin_r + ry * cos_r

    hw = w / 2.0
    hh = h / 2.0
    eps = 1e-5
    if abs(local_x) > hw + eps or abs(local_y) > hh + eps:
        return None

    norm_x = (local_x + hw) / w
    norm_y = (local_y + hh) / h
    res_w, res_h = screen_resolution
    u = min(res_w - 1, max(0, round(norm_x * res_w)))
    v = min(res_h - 1, max(0, round(norm_y * res_h)))
    return (u, v)

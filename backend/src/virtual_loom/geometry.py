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
from typing import Any

from virtual_loom.schemas import Bezel, CalibrationPoints, DeviceProfile, SlotPose


def station_to_pose(
    station_mm: tuple[float, float], body_size_mm: tuple[float, float, float]
) -> SlotPose:
    """Cog v2 uses the bottom left datum (-40, 86) relative to a fixed station."""
    x, y = station_mm
    w, h, _ = body_size_mm
    return SlotPose(center_mm=(x - 40 + w / 2, y + 86 - h / 2))


def mounted_profile(
    profiles: dict[str, DeviceProfile], profile_id: str, station_mm: tuple[float, float]
) -> dict[str, Any]:
    profile = profiles.get(profile_id)
    if profile is None:
        raise ValueError(f"Unknown profile_id: {profile_id}")
    return {
        **profile.model_dump(exclude={"body_size_mm"}),
        "profile_id": profile_id,
        "station_mm": station_mm,
        "physical_size_mm": profile.body_size_mm,
        "pose": station_to_pose(station_mm, profile.body_size_mm),
    }


def _screen_offset(yaw_deg: float, bezel: Bezel) -> tuple[float, float]:
    top, right, bottom, left = bezel
    dx, dy = (left - right) / 2, (top - bottom) / 2
    angle = math.radians(yaw_deg)
    c, s = math.cos(angle), math.sin(angle)
    return dx * c - dy * s, dx * s + dy * c


def screen_geometry(
    pose: SlotPose, size: tuple[float, float, float], bezel: Bezel
) -> tuple[tuple[float, float], float, float]:
    """Rotate the active-display offset about the body centre."""
    top, right, bottom, left = bezel
    dx, dy = _screen_offset(pose.yaw_deg, bezel)
    cx, cy = pose.center_mm
    return (cx + dx, cy + dy), size[0] - left - right, size[1] - top - bottom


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


def calibration_to_body(
    cal: CalibrationPoints, thickness: float, bezel: Bezel
) -> tuple[SlotPose, tuple[float, float, float]]:
    (x, y), yaw, w, h = corners_to_pose(cal.physical_mm)
    dx, dy = _screen_offset(yaw, bezel)
    top, right, bottom, left = bezel
    return SlotPose(center_mm=(round(x - dx, 6), round(y - dy, 6)), yaw_deg=yaw), (
        round(w + left + right, 6), round(h + top + bottom, 6), thickness
    )


def build_calibration_points(
    pose: SlotPose,
    physical_size_mm: tuple[float, float, float],
    screen_resolution: tuple[int, int],
    bezel_mm: Bezel = (0, 0, 0, 0),
) -> CalibrationPoints:
    """Build CalibrationPoints from a SlotPose, physical size, and screen resolution."""
    res_w, res_h = screen_resolution
    pixel = [[0, 0], [res_w, 0], [res_w, res_h], [0, res_h]]
    center, w, h = screen_geometry(pose, physical_size_mm, bezel_mm)
    if min(w, h, physical_size_mm[2], res_w, res_h) <= 0:
        raise ValueError("Invalid active screen dimensions")
    physical_mm = pose_to_corners(center, pose.yaw_deg, w, h)
    return CalibrationPoints(pixel=pixel, physical_mm=physical_mm)


def world_mm_to_pixel(
    pose: SlotPose,
    physical_size_mm: tuple[float, float, float],
    screen_resolution: tuple[int, int],
    x_mm: float,
    y_mm: float,
    bezel_mm: Bezel = (0, 0, 0, 0),
) -> tuple[int, int] | None:
    """Map world (x_mm, y_mm) to integer screen pixel (u, v), or None if outside."""
    (cx, cy), w, h = screen_geometry(pose, physical_size_mm, bezel_mm)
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

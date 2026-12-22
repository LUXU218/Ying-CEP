"""Find the small connected patch under a click in a transparent PNG sequence."""

import json
from pathlib import Path
import sys

if __name__ == "__main__" and len(sys.argv) == 4:
    sys.path.insert(0, sys.argv[3])

import cv2 as cv
import numpy as np


class RegionError(ValueError):
    """The seed does not define one safe, localized selection."""


def read_frame(directory, index, size):
    if type(index) is not int or index < 0:
        raise RegionError("无效的抠图帧号。")
    data = np.fromfile(directory / f"frame-{index + 1:08d}.png", dtype=np.uint8)
    image = cv.imdecode(data, cv.IMREAD_UNCHANGED) if data.size else None
    if image is None or image.shape != (size[1], size[0], 4) or image.dtype != np.uint8:
        raise RegionError(f"请检查第 {index + 1} 帧的尺寸和透明通道。")
    return image


def _patch(roi, sx, sy, threshold, thin):
    radius = 3 if thin else 1
    patch = roi[max(0, sy - radius):sy + radius + 1, max(0, sx - radius):sx + radius + 1]
    color = np.median(patch[patch[:, :, 3] > 0, :3], axis=0).astype(np.float32)
    # Separate planes avoid RGB float temporaries and per-pixel reductions.
    b, g, r, alpha = cv.split(roi)
    b, g, r = b - color[0], g - color[1], r - color[2]
    if thin:
        # A 3x3 median misses one-pixel slits. Follow the blend of click and background colors.
        db, dg, dr = b[sy, sx], g[sy, sx], r[sy, sx]
        length2 = db*db + dg*dg + dr*dr
        if length2 < max(45, threshold) ** 2:
            raise RegionError("点位靠近边缘，请点在色块中心。")
        blend = (b*db + g*dg + r*dr) / length2
        mismatch = (b - blend*db)**2 + (g - blend*dg)**2 + (r - blend*dr)**2
        return (alpha > 0) & (blend >= .35) & (blend <= 1.9) & (mismatch < threshold ** 2)
    distance = b*b + g*g + r*r
    # Penalize chroma changes at partially transparent bridges of similar brightness.
    chroma = distance - (b + g + r) ** 2 / 3
    return (alpha > 0) & (distance + 2 * chroma < threshold ** 2)


def region_path(image, point, tolerance=40):
    """Return an editable polygon in image coordinates normalized to the unit square."""
    if image.ndim != 3 or image.shape[2] != 4 or image.dtype != np.uint8:
        raise ValueError("请使用带透明通道的 8 位 PNG 序列。")
    if len(point) != 2 or not all(0 <= v <= 1 for v in point) or not 0 <= tolerance <= 100:
        raise ValueError("选点或容差超出范围。")
    height, width = image.shape[:2]
    x = min(int(point[0] * width), width - 1)
    y = min(int(point[1] * height), height - 1)
    if not image[y, x, 3]:
        raise RegionError("这里已经透明，请点在残留色块内部。")

    # A connected patch can only extend beyond a small window if it touches its rim.
    limit = min(512, max(48, max(width, height) // 7))
    radius = 48
    while True:
        left, top = max(0, x - radius), max(0, y - radius)
        roi = image[top:y + radius + 1, left:x + radius + 1]
        sx, sy = x - left, y - top
        for thin in (False, True):
            valid = _patch(roi, sx, sy, 7 + tolerance * .5, thin).astype(np.uint8)
            if valid[sy, sx]:
                area, _, _, (a, b, w, h) = cv.floodFill(valid, None, (sx, sy), 2, flags=4)
                if area >= 4:
                    break
        else:
            raise RegionError("未找到连续色块，请换个位置或增大容差。")
        extent = max(sx - a, sy - b, a + w - 1 - sx, b + h - 1 - sy)
        if extent < radius or radius == limit:
            break
        radius = min(radius * 4, limit)
    if thin and (area > 3 * max(w, h) or area > 256):
        raise RegionError("点位靠近边缘，请点在色块中心。")
    if area > width * height * 0.025 or extent >= limit:
        raise RegionError("选区过大，请勾选「跨区域」或减小容差。")
    mask = (valid[b:b + h, a:a + w] == 2).astype(np.uint8)
    # The editor accepts a single outer contour. Refuse to erase foreground islands.
    contours, _ = cv.findContours(mask, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
    filled = np.zeros_like(mask)
    cv.drawContours(filled, contours, -1, 1, cv.FILLED)
    visible = roi[b:b + h, a:a + w, 3] > 0
    if np.count_nonzero((filled > mask) & visible) > max(2, area * 0.01):
        raise RegionError("选区中还有独立细节，请勾选「跨区域」或减小容差。")

    # Transparent pinholes at the outer edge do not need their own vertices.
    # Close shallow notches only where doing so cannot remove visible pixels.
    if area >= 64:
        closed = cv.morphologyEx(filled, cv.MORPH_CLOSE, np.ones((9, 9), np.uint8))
        np.copyto(filled, closed, where=~visible)

    # Pixel centers from findContours would leave a thin ring after rasterizing.
    # Work on a quarter-pixel grid and include the mixed pixels along broad edges.
    factor = 4
    scaled = cv.resize(filled, None, fx=factor, fy=factor, interpolation=cv.INTER_NEAREST)
    border = 8 if area >= 64 else 0
    if border:
        scaled = cv.copyMakeBorder(scaled, border, border, border, border, cv.BORDER_CONSTANT)
        kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (7, 7))
        cv.dilate(scaled, kernel, dst=scaled)
        scaled *= 255
        cv.GaussianBlur(scaled, (13, 13), 2, dst=scaled)
        cv.threshold(scaled, 127, 255, cv.THRESH_BINARY, dst=scaled)
    contours, _ = cv.findContours(scaled, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
    contour = max(contours, key=cv.contourArea)
    epsilon = 0.95 * factor if area >= 64 else 0.35 * factor
    corners = cv.approxPolyDP(contour, epsilon, True)
    while len(corners) > 64:
        epsilon *= 1.25
        corners = cv.approxPolyDP(contour, epsilon, True)
    pts = (corners[:, 0, :] + 0.5 - border) / factor + [left + a, top + b]
    result = np.clip(pts / [width, height], 0, 1)
    seed = ((sx - a + 0.5) * factor + border - 0.5, (sy - b + 0.5) * factor + border - 0.5)
    if len(result) < 3 or cv.pointPolygonTest(corners, seed, False) < 0:
        raise RegionError("选区太细，请放大后点在色块中间。")
    return result.tolist()


def detect(request):
    image = read_frame(Path(request["directory"]), request["index"], (request["width"], request["height"]))
    return {"path": region_path(image, request["point"], request.get("tolerance", 40))}


def run_cli(process, failure, **kwargs):
    cv.setNumThreads(2)
    try:
        request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8-sig"))
        result = process(request, **kwargs)
    except ValueError as error:
        result = {"error": str(error)}
    except (OSError, cv.error) as error:
        print(error, file=sys.stderr)
        result = {"error": failure}
    Path(sys.argv[2]).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    run_cli(detect, "抠图帧读取失败，请确认序列完整。")

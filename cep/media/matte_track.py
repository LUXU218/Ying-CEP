"""Track an editable polygon through an existing RGBA sequence in both directions."""

import json
from pathlib import Path
import sys

if __name__ == "__main__":
    # The embedded interpreter does not add the directory of the running script.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    if len(sys.argv) == 4:
        sys.path.insert(0, sys.argv[3])

import cv2 as cv
import numpy as np

from matte_region import RegionError, read_frame, region_path, run_cli


class Lost(Exception):
    """End this direction without filling the remaining frames with a stale path."""


def bounds(path, size, pad=0):
    lo = np.maximum(0, np.floor(path.min(0)).astype(int) - pad)
    hi = np.minimum(size, np.ceil(path.max(0)).astype(int) + pad + 1)
    return lo, hi


def polygon_mask(path, lo, hi):
    mask = np.zeros(tuple((hi - lo)[::-1]), np.uint8)
    return cv.fillPoly(mask, [np.rint(path - lo - .5).astype(np.int32)], 1)


def crop(image, lo, hi):
    return image[lo[1]:hi[1], lo[0]:hi[0]]


def translate(before, after, path, size, deform):
    # Keep the RGB behind soft edges. The alpha channel also disambiguates a flat
    # silhouette, but should not dominate when it is the part needing repair.
    margin = min(40, max(12, int(np.ptp(path, axis=0).max() * .2)))
    lo, hi = bounds(path, size, margin)
    radius = min(224, max(32, max(size) // 14))
    left, right = np.maximum(0, lo - radius), np.minimum(size, hi + radius)
    reference, search = crop(before, lo, hi), crop(after, left, right)
    if not search[:, :, 3].any():
        raise Lost("empty")

    def features(image):
        gray = cv.cvtColor(image, cv.COLOR_BGRA2GRAY)
        return cv.merge([gray, cv.convertScaleAbs(image[:, :, 3], alpha=.32)])

    tpl = features(reference)
    if cv.meanStdDev(tpl)[1].max() < 2:
        raise Lost("uncertain")
    scores = cv.matchTemplate(features(search), tpl, cv.TM_CCOEFF_NORMED)
    _, peak, _, (x, y) = cv.minMaxLoc(scores)
    if peak < .62:
        raise Lost("uncertain")
    # Reject two near-identical, separated matches (e.g. repeating texture).
    mask_radius = max(6, min(tpl.shape[:2]) // 4)
    cv.circle(scores, (x, y), mask_radius, -1., -1)
    if scores.max() >= peak - .012:
        raise Lost("uncertain")
    delta = left + (x, y) - lo
    moved = crop(after, lo + delta, hi + delta)
    selected = (polygon_mask(path, lo, hi) > 0) & (reference[:, :, 3] > 0)
    count = np.count_nonzero(selected)
    if not count:
        raise Lost("empty")
    # A matching background alone is insufficient if the target has disappeared.
    similar = cv.inRange(cv.absdiff(reference, moved), (0, 0, 0, 0), (44, 44, 44, 255))
    if np.count_nonzero(similar & selected & (moved[:, :, 3] > 0)) / count < .42:
        raise Lost("uncertain")
    predicted = np.asarray(path + delta, np.float32)
    if deform:
        predicted += adjust_vertices(reference, moved, path - lo)
    return predicted, delta


def adjust_vertices(reference, moved, local):
    # After the coarse translation, fit only reversible, short deformations.
    # Smooth patches with no reliable corner retain the common displacement.
    a, b = (cv.cvtColor(image, cv.COLOR_BGRA2GRAY) for image in (reference, moved))
    pts = np.asarray(local - .5, np.float32)
    params = dict(winSize=(11, 11), maxLevel=0)
    next_pts, status, err = cv.calcOpticalFlowPyrLK(a, b, pts, None, **params)
    back, reverse, _ = cv.calcOpticalFlowPyrLK(b, a, next_pts, None, **params)
    change = next_pts - pts
    reliable = (status[:, 0] != 0) & (reverse[:, 0] != 0) & (err[:, 0] < 22)
    reliable &= (np.linalg.norm(back - pts, axis=1) < 1.5) & (np.linalg.norm(change, axis=1) < 7)
    change[~reliable] = 0
    return change


def match_corners(path, previous):
    # The editor interpolates by vertex index. Keep the strongest bends, then
    # split long edges until both polygons have the same number of vertices.
    while len(path) > len(previous):
        a = path - np.roll(path, 1, axis=0)
        b = np.roll(path, -1, axis=0) - path
        area = np.abs(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0])
        path = np.delete(path, area.argmin(), axis=0)
    while len(path) < len(previous):
        edge = np.roll(path, -1, axis=0) - path
        k = np.linalg.norm(edge, axis=1).argmax()
        path = np.insert(path, k + 1, path[k] + .5 * edge[k], axis=0)
    if cv.contourArea(path, oriented=True) * cv.contourArea(previous, oriented=True) < 0:
        path = path[::-1]
    # Automatic selections have at most 64 corners. Score all rotations at once.
    indices = np.arange(len(path))
    rotations = path[indices - indices[:, None]]
    return rotations[np.sum((rotations - previous) ** 2, axis=(1, 2)).argmin()]


def refine_region(image, predicted, seed, color, tolerance, size):
    # Choose a point inside the translated mask, away from its boundary and
    # close to the original fill color, so a narrow moving strand can split.
    lo, hi = bounds(predicted, size, 1)
    roi = crop(image, lo, hi)
    mask = polygon_mask(predicted, lo, hi) & (roi[:, :, 3] > 0)
    y, x = np.nonzero(mask)
    if not len(x):
        raise Lost("empty")
    distance = cv.distanceTransform(mask, cv.DIST_L2, 5)[y, x]
    # A 3x3 window can contain more hair than slit. For narrow selections,
    # average only the pixels inside the predicted shape.
    if distance.max() < 2:
        count = cv.boxFilter(mask, cv.CV_32F, (3, 3), normalize=False)
        total = cv.boxFilter(roi[:, :, :3] * mask[:, :, None], cv.CV_32F, (3, 3), normalize=False)
        colors = total[y, x] / count[y, x, None]
    else:
        colors = cv.blur(roi, (3, 3))[y, x, :3]
    diff = np.linalg.norm(colors - color, axis=1)
    rank = diff + .5 * np.hypot(x + lo[0] - seed[0], y + lo[1] - seed[1]) - distance
    best = rank.argmin()
    if diff[best] > 12 + tolerance * .6:
        raise Lost("uncertain")
    point = lo + (x[best], y[best]) + .5
    try:
        result = region_path(image, point / size, tolerance)
    except RegionError as error:
        raise Lost("uncertain") from error
    path = np.asarray(np.asarray(result) * size, np.float32)
    # A sudden expansion beyond the translated patch suggests a color leak.
    lo, hi = bounds(np.vstack([path, predicted]), size)
    a, b = (polygon_mask(p, lo, hi) for p in (path, predicted))
    if cv.countNonZero(a & b) < .36 * max(cv.countNonZero(a), cv.countNonZero(b)):
        raise Lost("uncertain")
    return match_corners(path, predicted), point


def track(request, progress=None):
    size = np.asarray([request["width"], request["height"]], int)
    first, key, last = request["start"], request["index"], request["end"]
    directory = Path(request["directory"])
    points = np.asarray(request["path"], np.float32)
    if not 0 <= first <= key <= last or points.ndim != 2 or points.shape[1] != 2 or len(points) < 3:
        raise ValueError("请检查选区和帧范围。")
    if not ((points >= 0) & (points <= 1)).all() or not cv.contourArea(points):
        raise ValueError("请在画面内勾勒有面积的选区。")
    initial = np.asarray(points * size, np.float32)
    anchor = read_frame(directory, key, size)
    lo, hi = bounds(initial, size)
    region = crop(anchor, lo, hi)
    selected = (polygon_mask(initial, lo, hi) > 0) & (region[:, :, 3] > 0)
    if not selected.any():
        raise ValueError("参考选区已透明，请点在残留色块内部。")
    click = None
    if request.get("point") is not None:
        click = np.asarray(request["point"])
        if click.shape != (2,) or not ((click >= 0) & (click <= 1)).all() or len(points) > 64:
            raise ValueError("自动识别的选区已改变，请重新选点。")
        click = click * size
        color = np.median(region[selected, :3], axis=0)
    frames = [{"index": key, "path": request["path"]}]
    stops = []
    for step, end in ((-1, first), (1, last)):
        previous, path = anchor, initial
        seed = click
        for index in range(key + step, end + step, step):
            image = read_frame(directory, index, size)
            try:
                path, delta = translate(previous, image, path, size, deform=seed is None)
                if seed is not None:
                    path, seed = refine_region(image, path, seed + delta, color, request.get("tolerance", 40), size)
                if (path < 0).any() or (path > size).any():
                    raise Lost("outside")
            except Lost as lost:
                stops.append({"index": index, "reason": str(lost)})
                break
            frames.append({"index": index, "path": (path / size).round(7).tolist()})
            previous = image
            if progress:
                progress({"index": index, "done": len(frames), "total": last - first + 1})
    return {"frames": sorted(frames, key=lambda frame: frame["index"]), "stops": stops}


if __name__ == "__main__":
    run_cli(track, "抠图跟踪失败，请确认序列完整。", progress=lambda event: print(json.dumps(event), flush=True))

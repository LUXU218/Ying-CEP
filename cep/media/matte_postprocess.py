"""Shared matting post-processing: active bbox cropping, color decontamination, edge refinement, and temporal stability."""

from __future__ import annotations

from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from functools import cache
from itertools import islice
import os
import sys

import numpy as np
from PIL import Image, ImageFilter


@cache
def _get_cv2():
    """Lightweight ONNX deployments omit OpenCV. Probe only once per process."""
    try:
        import cv2
    except ImportError as error:
        print(f"OpenCV unavailable, using NumPy/Pillow matte filters: {error}", file=sys.stderr, flush=True)
        return None
    return cv2


@cache
def _get_ndimage():
    try:
        from scipy import ndimage
    except ImportError as error:
        print(f"SciPy unavailable, using NumPy/Pillow matte filters: {error}", file=sys.stderr, flush=True)
        return None
    return ndimage


def _box_blur_2d(array: np.ndarray, radius: int, out=None) -> np.ndarray:
    """Separable box filter with replicated borders, including the lightweight CPU runtime."""
    k = max(3, int(radius) | 1)
    cv2 = _get_cv2()
    if cv2 is not None:
        return cv2.blur(array, (k, k), dst=out, borderType=cv2.BORDER_REPLICATE)
    ndimage = _get_ndimage()
    if out is None:
        out = np.empty_like(array, dtype=np.float32)
    if ndimage is not None:
        ndimage.uniform_filter1d(array, k, axis=0, mode="nearest", output=out)
        ndimage.uniform_filter1d(out, k, axis=1, mode="nearest", output=out)
        return out

    # Use double precision only for the running sum. Subtracting long float32
    # prefixes can otherwise erase faint foreground colors near the far edge.
    for axis in (0, 1):
        src, dst = (np.moveaxis(a, axis, 0) for a in (array, out))
        rows = src.shape[0]
        prefix = np.empty((rows + k, *src.shape[1:]), dtype=np.float64)
        pad = k // 2
        prefix[0] = 0
        prefix[1:pad+1] = src[0]
        prefix[pad+1:pad+1+rows] = src
        prefix[pad+1+rows:] = src[-1]
        np.cumsum(prefix, axis=0, out=prefix)
        np.subtract(prefix[k:], prefix[:-k], out=dst)
        dst /= k
        array = out
    return out


def _gaussian_blur_2d(array: np.ndarray, sigma: float) -> np.ndarray:
    if sigma <= 0.05:
        return array
    cv2 = _get_cv2()
    if cv2 is not None:
        return cv2.GaussianBlur(array, (0, 0), sigmaX=sigma, sigmaY=sigma, borderType=cv2.BORDER_REPLICATE)
    img = Image.fromarray((np.clip(array, 0.0, 1.0) * 255.0).round().astype(np.uint8), mode="L")
    blurred = img.filter(ImageFilter.GaussianBlur(radius=float(sigma)))
    return np.asarray(blurred, dtype=np.float32) / 255.0


def _morph_gray(alpha_u8: np.ndarray, radius: int, erode: bool) -> np.ndarray:
    if radius <= 0:
        return alpha_u8
    size = radius * 2 + 1
    cv2 = _get_cv2()
    if cv2 is not None:
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (size, size))
        return cv2.erode(alpha_u8, kernel) if erode else cv2.dilate(alpha_u8, kernel)
    ndimage = _get_ndimage()
    if ndimage is not None:
        op = ndimage.minimum_filter if erode else ndimage.maximum_filter
        return op(alpha_u8, size=size, mode="nearest")
    img = Image.fromarray(alpha_u8, mode="L")
    filt = ImageFilter.MinFilter(size=size) if erode else ImageFilter.MaxFilter(size=size)
    return np.asarray(img.filter(filt), dtype=np.uint8)


def active_alpha_bbox(source_alpha: np.ndarray, min_saving_ratio: float = 0.85) -> tuple[int, int, int, int] | None:
    """Return tight non-transparent bbox (x0, y0, x1, y1) when significant transparent margins exist."""
    if source_alpha is None or source_alpha.ndim != 2:
        return None
    h, w = source_alpha.shape
    if h < 16 or w < 16 or int(source_alpha.min()) > 0:
        return None
    # The bounding box needs occupied rows and columns, not coordinates for every pixel.
    rows = np.flatnonzero(source_alpha.any(axis=1))
    if not rows.size:
        return None
    columns = np.flatnonzero(source_alpha.any(axis=0))
    y0, y1 = int(rows[0]), int(rows[-1]) + 1
    x0, x1 = int(columns[0]), int(columns[-1]) + 1
    area_ratio = ((x1 - x0) * (y1 - y0)) / float(w * h)
    if (x1 - x0) < 16 or (y1 - y0) < 16 or area_ratio >= min_saving_ratio:
        return None
    return (x0, y0, x1, y1)


def estimate_foreground_fb(rgb_u8: np.ndarray, alpha_f: np.ndarray, r: int = 90, r2: int = 6) -> np.ndarray:
    """Fast Blur-Fusion foreground color estimation (Forte & Pitie 2020) to remove edge halos."""
    h, w = alpha_f.shape
    scale = max(h, w) / 1080.0
    r_big = max(15, round(r * scale))
    r_small = max(3, round(r2 * scale))
    if h * w > 3_000_000:
        # Each output stripe needs both filters' radii of context. Use the
        # original long edge to keep kernel sizes independent of stripe height.
        reach = r_big // 2 + r_small // 2
        out = np.empty_like(rgb_u8)
        rows = max(1, 1048576 // w)
        for y in range(0, h, rows):
            start, stop = max(0, y-reach), min(h, y+rows+reach)
            band = _foreground_band(rgb_u8[start:stop], alpha_f[start:stop], r_big, r_small)
            out[y:y+rows] = band[y-start:y-start+min(rows, h-y)]
        return out
    return _foreground_band(rgb_u8, alpha_f, r_big, r_small)


def _foreground_band(rgb_u8, alpha_f, r_big, r_small):
    cv2 = _get_cv2()
    if cv2 is None:
        alpha_f = np.clip(alpha_f, 0, 1).astype(np.float32, copy=False)
    inv = 1 - alpha_f
    avg = _box_blur_2d(alpha_f, r_big)
    bg_norm = 1 - avg
    avg += 1e-5
    bg_norm += 1e-5
    solid = alpha_f - .92
    solid /= .08
    np.clip(solid, 0, 1, out=solid)

    # The box filters never mix channels. Reuse single-plane buffers instead
    # of expanding alpha, its inverse and both denominators to three channels.
    fg, bg, err = (np.empty_like(alpha_f) for _ in range(3))
    channels = cv2.split(rgb_u8) if cv2 is not None else np.moveaxis(rgb_u8, 2, 0)
    result = []
    for channel in channels:
        if cv2 is not None:
            img = cv2.multiply(channel, 1/255, dtype=cv2.CV_32F)
        else:
            img = channel.astype(np.float32)
            img /= 255
        np.multiply(img, alpha_f, out=fg)
        np.multiply(img, inv, out=bg)
        for plane, norm in ((fg, avg), (bg, bg_norm)):
            _box_blur_2d(plane, r_big, out=plane)
            plane /= norm
            _box_blur_2d(plane, r_small, out=plane)
        np.multiply(alpha_f, fg, out=err)
        np.subtract(img, err, out=err)
        bg *= inv
        err -= bg
        err *= alpha_f
        fg += err
        np.clip(fg, 0, 1, out=fg)
        if cv2 is not None:
            img -= fg
            img *= solid
            fg += img
            result.append(cv2.convertScaleAbs(fg, alpha=255))
        else:
            np.subtract(1, solid, out=err)
            fg *= err
            img *= solid
            fg += img
            fg *= 255
            result.append(np.rint(fg, out=fg).astype(np.uint8))
    return cv2.merge(result) if cv2 is not None else np.stack(result, axis=2)


def clean_alpha_mist(alpha_f: np.ndarray, low: float = 0.025, high: float = 0.985) -> np.ndarray:
    """Suppress faint background mist and tiny disconnected low-confidence specks while keeping hair gradients."""
    out = np.subtract(alpha_f, low, dtype=np.float32)
    out /= high - low
    np.clip(out, 0, 1, out=out)
    cv2 = _get_cv2()
    if cv2 is not None:
        nz = (out > 0.01).view(np.uint8)
        num, labels, stats, _ = cv2.connectedComponentsWithStats(nz, connectivity=8)
        if num > 2:
            min_area = max(32, int(alpha_f.shape[0] * alpha_f.shape[1] * 0.0012))
            small = stats[:, cv2.CC_STAT_AREA] < min_area
            small[0] = False
            if small.any():
                # One confident pixel protects its entire component.
                small[labels[out >= 0.58]] = False
                out[small[labels]] = 0
    return out


def protect_trimap(alpha_u8, sam_prob, classes=None):
    """Use only solid semantic interior. Unknown trimap pixels belong to the matting network."""
    cv2 = _get_cv2()
    if sam_prob is None or cv2 is None:
        return alpha_u8
    h, w = alpha_u8.shape
    if sam_prob.shape != (h, w):
        sam_prob = cv2.resize(sam_prob, (w, h))
    confident = (sam_prob >= 0.95).view(np.uint8)
    if classes is not None:
        confident[classes != 2] = 0
    # The distance is measured on the semantic prediction, independently of any
    # holes in the predicted alpha. Coarse masks cannot establish a hair boundary.
    depth = cv2.distanceTransform(confident, cv2.DIST_L2, 3)
    margin = max(3, min(h, w) / 120)
    depth /= margin
    depth -= 1
    np.clip(depth, 0, 1, out=depth)
    depth *= 255
    floor = np.rint(depth, out=depth).astype(np.uint8)
    return np.maximum(alpha_u8, floor, out=floor)


def fill_interior_pinholes(alpha_f, rgb_u8=None, sam_prob=None):
    """Legacy masks without semantics can only support tiny fully enclosed pinholes."""
    cv2 = _get_cv2()
    if cv2 is None:
        return alpha_f
    if sam_prob is not None:
        protected = protect_trimap((alpha_f * 255).round().astype(np.uint8), sam_prob)
        return np.maximum(alpha_f, protected.astype(np.float32) / 255)
    if rgb_u8 is None or min(alpha_f.shape) < 64:
        return alpha_f
    # Limit compatibility cleanup to fully transparent defects surrounded by
    # opaque pixels. An opening at the contour cannot satisfy the solid ring.
    _, labels, stats, _ = cv2.connectedComponentsWithStats((alpha_f < 1).view(np.uint8), connectivity=8)
    result = alpha_f
    possible = np.flatnonzero((stats[1:, 2] <= 3) & (stats[1:, 3] <= 3)) + 1
    for i in possible:
        x, y, w, h, _ = stats[i]
        if min(x, y, alpha_f.shape[0]-y-h, alpha_f.shape[1]-x-w) < 4:
            continue
        region = np.s_[y-4:y+h+4, x-4:x+w+4]
        patch = labels[region]
        mask = patch == i
        if np.all((patch == 0) | mask) and not np.any(alpha_f[region][mask]):
            if result is alpha_f:
                result = alpha_f.copy()
            result[region][mask] = 1
    return result


def refine_alpha(
    alpha_u8: np.ndarray,
    *,
    edge_shift: float = 0.0,
    feather: float = 0.0,
    clean_mist: bool = True,
    rgb_u8: np.ndarray | None = None,
    sam_prob: np.ndarray | None = None,
) -> np.ndarray:
    """Apply optional mist cleanup, deep pinhole fill, sub-pixel edge choke/expand (-3..+3 px), and feathering (0..5 px)."""
    base_u8 = protect_trimap(alpha_u8, sam_prob) if sam_prob is not None else alpha_u8
    shift = max(-3.0, min(3.0, float(edge_shift)))
    cleanup = clean_mist and sam_prob is None
    if cleanup or abs(shift) < 1:
        alpha_f = np.divide(base_u8, 255, dtype=np.float32)
        if cleanup:
            alpha_f = clean_alpha_mist(alpha_f)
            alpha_f = fill_interior_pinholes(alpha_f, rgb_u8=rgb_u8)

    if abs(shift) >= 0.05:
        erode = shift < 0
        mag = abs(shift)
        r_lo = int(mag)
        frac = mag - r_lo
        if cleanup:
            base_u8 = np.rint(alpha_f * 255).astype(np.uint8)
        if r_lo:
            alpha_f = np.divide(_morph_gray(base_u8, r_lo, erode), 255, dtype=np.float32)
        if frac:
            high = np.divide(_morph_gray(base_u8, r_lo + 1, erode), 255, dtype=np.float32)
            alpha_f *= 1.0 - frac
            high *= frac
            alpha_f += high
        # Smooth morphological stair steps before the independently adjustable feather.
        alpha_f = _gaussian_blur_2d(alpha_f, 0.45)

    feather_px = max(0.0, min(5.0, float(feather)))
    if feather_px >= 0.05:
        alpha_f = _gaussian_blur_2d(alpha_f, feather_px * 0.65)

    return np.clip(alpha_f, 0, 1, out=alpha_f)


def guide_alpha_edges(rgb_u8, alpha_u8):
    """Align uncertain upsampled edges only where the source and alpha gradients agree."""
    # Stripe halos cover the local regression window while keeping 4K workspace bounded.
    result = alpha_u8.copy()
    height, width = alpha_u8.shape
    rows = max(1, 262144 // width)
    for start in range(0, height, rows):
        end = min(height, start + rows)
        top = max(0, start - 3)
        region = slice(top, end + 3)
        alpha = alpha_u8[region].astype(np.float32)
        mixed = (alpha > 0) & (alpha < 255)
        if not mixed.any():
            continue
        rgb = rgb_u8[region]
        luma = rgb[..., 0] * np.float32(.299) + rgb[..., 1] * np.float32(.587) + rgb[..., 2] * np.float32(.114)
        mean = _box_blur_2d(luma, 7)
        opacity = _box_blur_2d(alpha, 7)
        var = np.maximum(_box_blur_2d(luma * luma, 7) - mean * mean, 0)
        avar = np.maximum(_box_blur_2d(alpha * alpha, 7) - opacity * opacity, 0)
        cov = _box_blur_2d(luma * alpha, 7) - mean * opacity
        agreement = cov * cov / ((var + 100) * (avar + 100))
        predicted = opacity + (luma - mean) * cov / (var + 100)
        # Limit correction to a fraction of one opacity step. Flat fields and fine textures stay untouched.
        weight = .65 * np.clip((agreement - .35) / .45, 0, 1)
        updated = alpha + weight * np.clip(predicted - alpha, -56, 56)
        band = slice(start - top, end - top)
        np.copyto(result[start:end], np.clip(updated[band], 0, 255).round().astype(np.uint8), where=mixed[band])
    return result


def apply_source_alpha(alpha_u8, source_alpha_u8):
    """Keep source transparency, rounding only once after multiplying the two 8-bit masks."""
    if source_alpha_u8 is None:
        return alpha_u8
    product = np.multiply(alpha_u8, source_alpha_u8, dtype=np.uint16)
    product += 127
    product //= 255
    return product.astype(np.uint8)


def save_rgba(path, rgb_u8, alpha_u8, **png_options):
    rgba = Image.fromarray(rgb_u8)
    rgba.putalpha(Image.fromarray(alpha_u8))
    rgba.save(path, **png_options)


def read_rgba(path):
    with Image.open(path) as image:
        if image.mode == "RGB" and "transparency" not in image.info:
            return np.asarray(image), None
        if "transparency" in image.info and "A" not in image.getbands():
            image = image.convert("RGBA")
        source = np.asarray(image.getchannel("A")) if "A" in image.getbands() else None
        return np.asarray(image.convert("RGB")), source


@contextmanager
def prefetch_frames(items, read=read_rgba):
    """Decode up to two frames ahead without changing propagation order."""
    items = iter(items)
    depth = 1 if (os.cpu_count() or 1) <= 2 else 2
    with ThreadPoolExecutor(max_workers=depth) as pool:
        pending = deque(pool.submit(read, item) for item in islice(items, depth))

        def ordered():
            for item in items:
                frame = pending.popleft().result()
                pending.append(pool.submit(read, item))
                yield frame
            while pending:
                yield pending.popleft().result()

        try:
            yield ordered()
        finally:
            for future in pending:
                if not future.cancel():
                    future.result()


class PngWriter:
    """Keep two encoders busy, report committed frames in order and drain before an OOM retry."""

    def __init__(self, total):
        self.total = total
        self.written = 0
        self.pending = deque()
        self.depth = 1 if (os.cpu_count() or 1) <= 2 else 2
        self.pool = ThreadPoolExecutor(max_workers=self.depth)

    def __enter__(self):
        return self

    def _commit(self):
        self.pending.popleft().result()
        self.written += 1
        print(f"progress={self.written}/{self.total}", flush=True)

    def submit(self, path, rgb, alpha):
        if self.written + len(self.pending) >= self.total:
            raise ValueError(f"Too many PNG frames, expected {self.total}.")
        if len(self.pending) == self.depth:
            self._commit()
        self.pending.append(self.pool.submit(save_rgba, path, rgb, alpha, compress_level=1))

    def __exit__(self, error_type, error, traceback):
        self.pool.shutdown(wait=True, cancel_futures=error_type is not None)
        if error_type is not None:
            # A later write may have finished after an earlier one failed. Never report it as a prefix.
            for future in self.pending:
                if not future.cancelled():
                    future.result()
            return
        while self.pending:
            self._commit()
        if self.written != self.total:
            raise ValueError(f"Incomplete PNG sequence: wrote {self.written} of {self.total}.")


def apply_matte_postprocess(
    rgb_u8: np.ndarray,
    alpha_u8: np.ndarray,
    source_alpha_u8: np.ndarray | None = None,
    *,
    decontaminate: bool = True,
    edge_shift: float = 0.0,
    feather: float = 0.0,
    clean_mist: bool = True,
    sam_prob: np.ndarray | None = None,
    protected: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Produce clean straight-alpha (rgb_u8, alpha_u8) ready to write as RGBA PNG."""
    # Without filtering or color correction the byte mask is already the desired opacity.
    if not (clean_mist or decontaminate) and sam_prob is None and abs(edge_shift) < .05 and feather < .05:
        return rgb_u8, apply_source_alpha(alpha_u8, source_alpha_u8)
    alpha_f = refine_alpha(
        alpha_u8,
        edge_shift=edge_shift,
        feather=feather,
        clean_mist=clean_mist,
        rgb_u8=rgb_u8,
        sam_prob=sam_prob,
    )
    if protected is not None:
        # Edge expansion, feathering and pinhole cleanup can otherwise undo a manual cut.
        alpha_f[protected] = np.divide(alpha_u8[protected], 255, dtype=np.float32)
    if decontaminate and float(alpha_f.max()) > 0.02 and float(alpha_f.min()) < 0.98:
        out_rgb = estimate_foreground_fb(rgb_u8, alpha_f)
    else:
        out_rgb = rgb_u8
    alpha_f *= 255
    out_alpha = np.rint(alpha_f, out=alpha_f).astype(np.uint8)
    return out_rgb, apply_source_alpha(out_alpha, source_alpha_u8)


def _color_delta(rgb, other):
    """Mean RGB distance with one float plane per channel operation."""
    diff = np.subtract(rgb[..., 0], other[..., 0], dtype=np.float32)
    np.abs(diff, out=diff)
    plane = np.empty_like(diff)
    for channel in (1, 2):
        np.subtract(rgb[..., channel], other[..., channel], out=plane, dtype=np.float32)
        diff += np.abs(plane, out=plane)
    diff /= 3.0
    return diff


def _flow_pair(first, second):
    """Return both directions on the same reduced grid. Each pair is computed once."""
    cv2 = _get_cv2()
    h, w = first.shape[:2]
    if cv2 is None or min(h, w) < 16:
        return None
    scale = min(1.0, 720 / max(h, w))
    size = (round(w * scale), round(h * scale))
    if min(size) < 16:
        return None

    def gray(rgb):
        plane = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        return cv2.resize(plane, size, interpolation=cv2.INTER_AREA) if scale < 1 else plane

    a, b = gray(first), gray(second)
    dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
    # A camera pan can exceed the patch search radius, particularly on fine,
    # repetitive textures. Seed both refinements with the measured translation.
    shift, response = cv2.phaseCorrelate(a.astype(np.float32), b.astype(np.float32))
    initial = None
    if response > 0.25 and np.isfinite(shift).all():
        initial = np.full((*a.shape, 2), shift, np.float32)
    backward = None if initial is None else -initial
    return dis.calc(a, b, initial), dis.calc(b, a, backward)


def _warp(cur_rgb, other_rgb, other_alpha, pair, reverse, sigma):
    cv2 = _get_cv2()
    h, w = other_alpha.shape
    if pair is None:
        # DIS requires at least one patch at the coarsest pyramid level.
        return other_alpha, np.exp(-_color_delta(cur_rgb, other_rgb) / sigma)
    forward, backward = pair[::-1] if reverse else pair
    fh, fw = forward.shape[:2]
    y, x = np.ogrid[:fh, :fw]
    back = cv2.remap(backward, x.astype(np.float32) + forward[..., 0],
                     y.astype(np.float32) + forward[..., 1], cv2.INTER_LINEAR)
    error2 = np.square(forward + back).sum(axis=2)
    limit = 0.75 + 0.005 * (forward * forward + back * back).sum(axis=2)
    visibility = np.clip(1 - error2 / limit, 0, 1)
    if (fh, fw) != (h, w):
        visibility = cv2.resize(visibility, (w, h))
    aligned = np.empty_like(other_alpha)
    # Only the reduced fields and output remain resident for the entire frame.
    rows = max(1, 262144 // w)
    xs = np.arange(w, dtype=np.float32)[None, :]
    for start in range(0, h, rows):
        stop = min(start + rows, h)
        ys = np.arange(start, stop, dtype=np.float32)[:, None]
        band = slice(start, stop)
        if (fh, fw) == (h, w):
            flow = forward[band]
        else:
            mx, my = np.broadcast_arrays((xs + .5) * (fw / w) - .5, (ys + .5) * (fh / h) - .5)
            flow = cv2.remap(forward, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        u = xs + flow[..., 0] * (w / fw)
        v = ys + flow[..., 1] * (h / fh)
        aligned[band] = cv2.remap(other_alpha, u, v, cv2.INTER_LINEAR)
        warped = cv2.remap(other_rgb, u, v, cv2.INTER_LINEAR)
        delta = _color_delta(cur_rgb[band], warped)
        # Reject disocclusions, texture changes and samples beyond the frame.
        visibility[band] *= (u >= 0) & (v >= 0) & (u <= w - 1) & (v <= h - 1)
        delta /= sigma
        np.square(delta, out=delta)
        np.negative(delta, out=delta)
        visibility[band] *= np.exp(delta, out=delta)
    return aligned, visibility


def _alpha_spread(alpha):
    """Compute the 5x5 range in two passes without copying a window per pixel."""
    def extrema(op):
        result = alpha
        for axis in (0, 1):
            source = np.moveaxis(result, axis, 0)
            target = source.copy()
            for offset in (1, 2):
                op(target[offset:], source[:-offset], out=target[offset:])
                op(target[:-offset], source[offset:], out=target[:-offset])
            result = np.moveaxis(target, 0, axis)
        return result

    return extrema(np.maximum) - extrema(np.minimum)


def _stabilize(frames, pairs, sigma, strength):
    _, rgb, current, _, protected = frames[1]
    result = current.copy()
    if strength <= 0:
        return result
    left, wl = _warp(rgb, frames[0][1], frames[0][2], pairs[0], True, sigma)
    right, wr = _warp(rgb, frames[2][1], frames[2][2], pairs[1], False, sigma)
    cv2 = _get_cv2()
    aligned = cv2 is not None and all(pair is not None for pair in pairs)
    if aligned:
        # Only replace an outlier when both warped neighborhoods agree. Hair,
        # motion blur and openings have high local alpha range even in a pan.
        kernel = np.ones((5, 5), np.uint8)
        spread = np.maximum(*(cv2.dilate(a, kernel) - cv2.erode(a, kernel) for a in (left, right)))
    else:
        spread = np.maximum(_alpha_spread(left), _alpha_spread(right))
    h, w = current.shape
    rows = max(1, 262144 // w)
    for start in range(0, h, rows):
        band = slice(start, start + rows)
        a, b, c = (frame[band].astype(np.float32) for frame in (left, right, current))
        wa, wb = wl[band], wr[band]
        stable = (np.minimum(wa, wb) > .48) & (np.abs(a-b) < 28) & (spread[band] < 24)
        mean = (a+b) * .5
        glitch = stable & (np.abs(c-mean) > 32)
        # Repair only holes in opaque regions. Transparent neighbors can miss a newly visible strand.
        glitch &= (c <= 3) & (mean > 245)
        detail = np.exp(-spread[band].astype(np.float32) / 40)
        wa = wa * strength * detail * np.exp(-np.abs(c-a) / 48)
        wb = wb * strength * detail * np.exp(-np.abs(c-b) / 48)
        blended = (c + wa*a + wb*b) / (1 + wa + wb)
        updated = np.where(glitch, mean, blended).round().astype(np.uint8)
        if protected is None:
            result[band] = updated
        else:
            np.copyto(result[band], updated, where=~protected[band])
    return result


def stabilize_video_alphas(rgb_frames, alpha_frames, sigma_color=14.0, strength=0.42, *, protection_masks=None):
    result = list(alpha_frames)
    window = MatteWindow(lambda i, rgb, mask, extra: result.__setitem__(i, mask), sigma_color, strength)
    masks = [None] * len(result) if protection_masks is None else protection_masks
    for i, (rgb, alpha, protected) in enumerate(zip(rgb_frames, result, masks, strict=True)):
        window.push(i, rgb, alpha, None, protected)
    window.finish()
    return result


class PipelinedWindow:
    """Overlap CPU compositing with GPU inference, keeping at most one pending frame."""

    def __init__(self, save):
        self.window = MatteWindow(save)
        self.worker = ThreadPoolExecutor(max_workers=1)
        self.pending = None

    def __enter__(self):
        return self

    def wait(self):
        pending, self.pending = self.pending, None
        if pending is not None:
            pending.result()

    def push(self, *frame):
        self.wait()
        self.pending = self.worker.submit(self.window.push, *frame)

    def __exit__(self, error_type, error, traceback):
        self.worker.shutdown(wait=True)
        self.wait()
        if error_type is None:
            self.window.finish()


class MatteWindow:
    """Keep original neighbors, including when a reverse pass starts at a new anchor."""

    def __init__(self, save, sigma_color=14.0, strength=0.42):
        self.save = save
        self.frames = []
        self.pair = None
        self.sigma = max(1.0, float(sigma_color))
        self.strength = strength

    def push(self, index, rgb, alpha, extra, protected=None):
        if self.frames and abs(index - self.frames[-1][0]) != 1:
            self.finish()
        if protected is not None:
            protected = np.asarray(protected, dtype=bool)
            if protected.shape != alpha.shape:
                raise ValueError("Protection mask must match the alpha frame.")
        self.frames.append((index, rgb, alpha, extra, protected))
        if len(self.frames) == 1:
            self.save(index, rgb, alpha, extra)
        elif len(self.frames) == 3:
            if self.pair is None:
                self.pair = _flow_pair(self.frames[0][1], self.frames[1][1])
            following = _flow_pair(self.frames[1][1], rgb)
            stabilized = _stabilize(self.frames, (self.pair, following), self.sigma, self.strength)
            mid, mid_rgb, _, mid_extra, _ = self.frames[1]
            self.save(mid, mid_rgb, stabilized, mid_extra)
            self.pair = following
            self.frames.pop(0)

    def finish(self):
        if len(self.frames) == 2:
            self.save(*self.frames[-1][:4])
        self.frames.clear()
        self.pair = None


def select_birefnet_prompt(alpha_u8: np.ndarray) -> dict | None:
    """Derive the cleanest MAM2 prompt from a BiRefNet soft alpha map.

    For single/dominant subjects (including pale anime illustrations where BiRefNet-512 may drop
    pale hair or faces), passing the tight cleaned bounding box lets MAM2 Hiera-Large + MEMatte
    recover full-resolution hair and face details instead of locking onto BiRefNet-512 mask holes.
    Falls back to a cleaned binary mask when multiple widely separated large subjects exist.
    """
    h, w = alpha_u8.shape
    peak = int(alpha_u8.max()) if alpha_u8.size else 0
    if peak < 38:
        return None
    thresh = 64 if peak >= 128 else max(24, peak // 2)
    mask = (alpha_u8 >= thresh).astype(np.uint8)
    total_fg = int(np.count_nonzero(mask))
    if total_fg == 0:
        return None

    major_boxes: list[tuple[int, int, int, int, int]] = []
    cv2 = _get_cv2()
    if cv2 is not None:
        _, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
        min_speck = max(32, int(h * w * 0.0015))
        min_major = max(min_speck, int(total_fg * 0.08))
        kept = stats[:, cv2.CC_STAT_AREA] >= min_speck
        kept[0] = False
        if kept.any():
            mask = kept[labels].view(np.uint8)
            total_fg = int(np.count_nonzero(mask))
        for i in np.flatnonzero(kept):
            area = int(stats[i, cv2.CC_STAT_AREA])
            if area >= min_major:
                x = int(stats[i, cv2.CC_STAT_LEFT])
                y = int(stats[i, cv2.CC_STAT_TOP])
                bw = int(stats[i, cv2.CC_STAT_WIDTH])
                bh = int(stats[i, cv2.CC_STAT_HEIGHT])
                major_boxes.append((x, y, x + bw, y + bh, area))

    xs, ys = np.flatnonzero(mask.any(axis=0)), np.flatnonzero(mask.any(axis=1))
    x0, x1 = int(xs[0]), int(xs[-1]) + 1
    y0, y1 = int(ys[0]), int(ys[-1]) + 1
    box_area = max(1, (x1 - x0) * (y1 - y0))
    fill_ratio = total_fg / float(box_area)

    # Check if there are 2+ genuinely far-apart major subjects with sparse gap in between.
    separated_multi = False
    if len(major_boxes) >= 2 and fill_ratio < 0.28:
        # Verify at least two major boxes do not overlap when expanded slightly.
        for idx in range(len(major_boxes)):
            ax0, ay0, ax1, ay1, _ = major_boxes[idx]
            for jdx in range(idx + 1, len(major_boxes)):
                bx0, by0, bx1, by1, _ = major_boxes[jdx]
                if ax1 + w * 0.05 < bx0 or bx1 + w * 0.05 < ax0 or ay1 + h * 0.05 < by0 or by1 + h * 0.05 < ay0:
                    separated_multi = True
                    break
            if separated_multi:
                break

    if separated_multi:
        hard = (alpha_u8 >= (128 if peak >= 128 else max(24, peak // 2))).astype(np.uint8) * 255
        return {"kind": "mask", "mask": hard, "pixels": int(np.count_nonzero(hard))}

    pad_x = w * 0.04
    pad_y = h * 0.04
    box = [
        max(0.0, float(x0) - pad_x),
        max(0.0, float(y0) - pad_y),
        min(float(w), float(x1) + pad_x),
        min(float(h), float(y1) + pad_y),
    ]
    return {"kind": "box", "box": box, "pixels": total_fg}

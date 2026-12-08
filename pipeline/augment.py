"""deskat sprite augmentation driver (ComfyUI + Qwen-Image-Edit-2511).

Commands
  slice                               cut the 48 source frames, strip background + outline, palette
  gen <move> [--frames 1,3,6] [--n 4] generate candidates (only frames whose references are picked)
  sheet <move>                        contact sheet of candidates per frame
  pick <move> 2,1,4,-,-,-             record picks ('-' = leave unchanged)
  build <move> [--scale 1.0]          normalize picks -> row PNG, GIF, animations entry, QA
  all --tier 1 [--n 4]                gen + sheet for every move of the tier, then stop
  status [move]                       what is picked / generated / next for each move

Generation order per move (each round waits for your picks):
  round 1: frame 1            (image 1 = reference)
  round 2: frames 3, 6        (image 2 = picked frame 1)
  round 3: frames 2, 4, 5     (image 2 = previous picked neighbour, image 3 = next picked neighbour)
Frames listed under "same" in moves.json are copied from another frame's pick, never generated.
"""
from __future__ import annotations

import argparse
import contextlib
try:
    import fcntl
except ImportError:  # Windows: no flock; only parallel agents need the lock
    fcntl = None
import io
import json
import sys
import time
import urllib.error
import urllib.request
import uuid
import zlib
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage as ndi

HERE = Path(__file__).resolve().parent
CONFIG, REF, WORK = HERE / "config", HERE / "reference", HERE / "work"
SHEET = REF / "iris.png"                    # the original hand-made sprite sheet
SOURCE = REF / "original_frames"            # its 48 frames cut out + source palette
PROP_WORK = WORK / "props"
GENERATED = WORK / "frame_by_frame"         # legacy v1 per-frame commands only (gen/pick/build)
CONTACT = PROP_WORK / "contact_sheets"
ROWS = GENERATED / "rows"
PREVIEWS = GENERATED / "previews"
POSES = REF / "poses"            # optional pose guides: poses/<move>/<n>.png
PICKS = PROP_WORK / "picks.json"
PATCH = GENERATED / "animations.patch.json"
QA = PROP_WORK / "QA.md"
WORKFLOW = CONFIG / "workflow_api.json"
MOVES = json.loads((CONFIG / "moves.json").read_text())

COMFY = "http://127.0.0.1:8188"
CELL = 181
FRAMES = 6
GEN_SIZE = 1024
KEYFRAMES = (1, 3, 6)
INBETWEENS = (2, 4, 5)

# Background / outline thresholds (measured on iris.png, see `slice` report)
BG_SUM_MAX = 24          # sheet background: R+G+B <= 24, connected to the cell edge
OUTLINE_MAX = 50         # outline pixels: max channel < 50
OUTLINE_DEPTH = 8        # peel at most this many px inward from the silhouette
PALETTE_SIZE = 64
GREEN_TOL = 90           # chroma-key distance to #00FF00


# ----------------------------------------------------------------------------- colour

def srgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    c = rgb.astype(np.float64) / 255.0
    c = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
    m = np.array([[0.4124564, 0.3575761, 0.1804375],
                  [0.2126729, 0.7151522, 0.0721750],
                  [0.0193339, 0.1191920, 0.9503041]])
    xyz = c @ m.T / np.array([0.95047, 1.0, 1.08883])
    f = np.where(xyz > 216 / 24389, np.cbrt(xyz), (24389 / 27 * xyz + 16) / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def nearest_palette(rgb: np.ndarray, pal_rgb: np.ndarray, pal_lab: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return (mapped rgb, deltaE) for an (N,3) array."""
    lab = srgb_to_lab(rgb)
    out = np.empty_like(rgb)
    de = np.empty(len(rgb))
    for i in range(0, len(rgb), 65536):
        d = ((lab[i:i + 65536, None, :] - pal_lab[None]) ** 2).sum(-1)
        j = d.argmin(1)
        out[i:i + 65536] = pal_rgb[j]
        de[i:i + 65536] = np.sqrt(d[np.arange(len(j)), j])
    return out, de


def load_palette() -> tuple[np.ndarray, np.ndarray]:
    p = json.loads((SOURCE / "palette.json").read_text())
    rgb = np.array([[int(h[i:i + 2], 16) for i in (1, 3, 5)] for h in p["colors"]], dtype=np.uint8)
    return rgb, srgb_to_lab(rgb)


# ----------------------------------------------------------------------------- masks

def edge_connected(mask: np.ndarray) -> np.ndarray:
    """Pixels of `mask` connected (8-way) to the image border."""
    lab, _ = ndi.label(mask, structure=np.ones((3, 3)))
    border = np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))
    border = border[border > 0]
    return np.isin(lab, border)


def peel_outline(rgba: np.ndarray, dark_max: int = OUTLINE_MAX, depth: int = OUTLINE_DEPTH) -> np.ndarray:
    """Remove the dark outline: repeatedly clear dark pixels touching transparency, up to `depth` px."""
    out = rgba.copy()
    for _ in range(depth):
        opaque = out[..., 3] > 0
        touching = opaque & ndi.binary_dilation(~opaque)
        dark = out[..., :3].max(-1) < dark_max
        hit = touching & dark
        if not hit.any():
            break
        out[hit] = 0
    return out


def keep_main_components(alpha: np.ndarray, min_frac: float = 0.02) -> np.ndarray:
    lab, n = ndi.label(alpha, structure=np.ones((3, 3)))
    if n == 0:
        return alpha
    sizes = ndi.sum(alpha, lab, range(1, n + 1))
    keep = [i + 1 for i, s in enumerate(sizes) if s >= min_frac * sizes.max()]
    return np.isin(lab, keep)


def bbox(alpha: np.ndarray):
    ys, xs = np.nonzero(alpha)
    if len(xs) == 0:
        return None
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


# ----------------------------------------------------------------------------- slice

def cell_rgb(sheet: np.ndarray, row: int, col: int) -> np.ndarray:
    return sheet[row * CELL:(row + 1) * CELL, col * CELL:(col + 1) * CELL]


def remove_black_bg(cell: np.ndarray) -> np.ndarray:
    bg = edge_connected(cell.astype(int).sum(-1) <= BG_SUM_MAX)
    rgba = np.dstack([cell, np.where(bg, 0, 255).astype(np.uint8)])
    rgba[bg, :3] = 0
    return rgba


def detect_grid(sheet: np.ndarray) -> dict:
    """Phase coherence of edge energy per candidate period, averaged over cells."""
    g = sheet.astype(float).mean(-1)
    periods = np.arange(1.5, 8.01, 0.01)
    scores = {}
    for axis in ("x", "y"):
        tot = np.zeros(len(periods))
        for r in range(sheet.shape[0] // CELL):
            for c in range(sheet.shape[1] // CELL):
                cell = g[r * CELL:(r + 1) * CELL, c * CELL:(c + 1) * CELL]
                e = np.abs(np.diff(cell, axis=1 if axis == "x" else 0)).sum(0 if axis == "x" else 1)
                idx = np.arange(len(e))
                tot += np.abs((e[None] * np.exp(2j * np.pi * idx[None] / periods[:, None])).sum(1)) / e.sum()
        tot /= (sheet.shape[0] // CELL) * (sheet.shape[1] // CELL)
        i = int(tot.argmax())
        scores[axis] = {"period": round(float(periods[i]), 2), "coherence": round(float(tot[i]), 3)}
    # A real integer pixel grid gives coherence well above 0.3; below 0.1 there is no usable grid.
    grid = all(s["coherence"] > 0.3 for s in scores.values())
    scores["native_scale"] = round(float(np.mean([scores["x"]["period"], scores["y"]["period"]])), 2) if grid else 1
    scores["grid_detected"] = grid
    return scores


def kmeans_lab(lab: np.ndarray, k: int, iters: int = 25, seed: int = 0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    # k-means++ init
    centers = [lab[rng.integers(len(lab))]]
    for _ in range(1, k):
        d = np.min(((lab[:, None] - np.array(centers)[None]) ** 2).sum(-1), 1)
        centers.append(lab[rng.choice(len(lab), p=d / d.sum())])
    centers = np.array(centers)
    for _ in range(iters):
        j = ((lab[:, None] - centers[None]) ** 2).sum(-1).argmin(1)
        new = np.array([lab[j == i].mean(0) if (j == i).any() else centers[i] for i in range(k)])
        if np.allclose(new, centers, atol=1e-3):
            break
        centers = new
    return j, centers


def cmd_slice(args) -> None:
    sheet = np.asarray(Image.open(SHEET).convert("RGB"))
    rows = MOVES["source_rows"]
    assert sheet.shape[:2] == (CELL * len(rows), CELL * FRAMES), f"unexpected sheet size {sheet.shape}"
    meta = {"cell": CELL, "frames": {}, "rows": {}}
    samples, rgb_samples = [], []
    check = Image.new("RGBA", (CELL * FRAMES, CELL * len(rows) * 2), (60, 60, 70, 255))
    for r, rid in enumerate(rows):
        (SOURCE / rid).mkdir(parents=True, exist_ok=True)
        bottoms = []
        for c in range(FRAMES):
            n = c + 1
            outlined = remove_black_bg(cell_rgb(sheet, r, c))
            clean = peel_outline(outlined)
            clean[..., 3] = np.where(keep_main_components(clean[..., 3] > 0), clean[..., 3], 0)
            clean[clean[..., 3] == 0, :3] = 0
            Image.fromarray(outlined).save(SOURCE / rid / f"{n}_outline.png")
            Image.fromarray(clean).save(SOURCE / rid / f"{n}.png")
            a = clean[..., 3] > 0
            bb = bbox(a)
            bottoms.append(bb[3])
            removed = int((outlined[..., 3] > 0).sum() - a.sum())
            meta["frames"][f"{rid}/{n}"] = {"bbox": bb, "area": int(a.sum()), "outline_px_removed": removed}
            px = clean[a][:, :3]
            rgb_samples.append(px)
            # two rows per source row in the check image: with outline / without outline
            for k, im in enumerate((outlined, clean)):
                check.alpha_composite(Image.fromarray(im), (c * CELL, (2 * r + k) * CELL))
        meta["rows"][rid] = {"baseline": int(np.median(bottoms)), "bottoms": bottoms}
    check.save(SOURCE / "_slice_check.png")

    # palette: k-means in Lab over all cat pixels (outline removed)
    allpx = np.concatenate(rgb_samples)
    rng = np.random.default_rng(0)
    sample = allpx[rng.choice(len(allpx), min(60000, len(allpx)), replace=False)]
    lab = srgb_to_lab(sample)
    j, centers = kmeans_lab(lab, args.colors)
    # convert centers to sRGB by taking the mean sRGB of members (keeps them in gamut)
    pal = np.array([sample[j == i].mean(0) if (j == i).any() else [0, 0, 0] for i in range(args.colors)]).round().astype(np.uint8)
    counts = np.bincount(j, minlength=args.colors)
    order = np.argsort(srgb_to_lab(pal)[:, 0])
    pal, counts = pal[order], counts[order]
    _, de = nearest_palette(allpx, pal, srgb_to_lab(pal))
    (SOURCE / "palette.json").write_text(json.dumps({
        "colors": ["#%02x%02x%02x" % tuple(p) for p in pal],
        "counts": counts.tolist(),
        "source_unique_colors": int(len(np.unique(allpx, axis=0))),
        "deltaE_mean": round(float(de.mean()), 2),
        "deltaE_p95": round(float(np.percentile(de, 95)), 2),
    }, indent=1))
    Image.fromarray(np.repeat(np.repeat(pal[None], 24, 0), 24, 1)).save(SOURCE / "_palette.png")

    meta["grid"] = detect_grid(sheet)
    meta["thresholds"] = {"bg_sum_max": BG_SUM_MAX, "outline_max": OUTLINE_MAX, "outline_depth": OUTLINE_DEPTH}
    (SOURCE / "meta.json").write_text(json.dumps(meta, indent=1))

    removed = [f["outline_px_removed"] for f in meta["frames"].values()]
    print(f"sliced {len(meta['frames'])} frames into {SOURCE}")
    print(f"  outline removed: {np.mean(removed):.0f} px per frame on average (min {min(removed)}, max {max(removed)})")
    print(f"  baselines (bottom y in the 181 cell): " + ", ".join(f"{k}={v['baseline']}" for k, v in meta["rows"].items()))
    g = meta["grid"]
    print(f"  pixel grid: x period {g['x']['period']} (coherence {g['x']['coherence']}), "
          f"y period {g['y']['period']} (coherence {g['y']['coherence']}) -> "
          + ("native scale %s" % g["native_scale"] if g["grid_detected"] else "no regular grid; native scale = 1 (sheet pixels)"))
    print(f"  palette: {args.colors} colours from {len(np.unique(allpx, axis=0))} unique; "
          f"mapping error dE mean {de.mean():.2f}, p95 {np.percentile(de, 95):.2f}")
    print(f"  check image: {SOURCE / '_slice_check.png'}")


# ----------------------------------------------------------------------------- comfy client

def http(method: str, path: str, data: bytes | None = None, headers: dict | None = None) -> bytes:
    req = urllib.request.Request(COMFY + path, data=data, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            return r.read()
    except urllib.error.URLError as e:
        sys.exit(f"ComfyUI not reachable at {COMFY} ({e}). Start it: cd comfyui && .venv/bin/python main.py --enable-manager")


def upload(img: Image.Image, name: str) -> str:
    buf = io.BytesIO()
    img.save(buf, "PNG")
    b = uuid.uuid4().hex
    body = (f"--{b}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{name}\"\r\n"
            "Content-Type: image/png\r\n\r\n").encode() + buf.getvalue() + \
           (f"\r\n--{b}\r\nContent-Disposition: form-data; name=\"overwrite\"\r\n\r\ntrue\r\n--{b}--\r\n").encode()
    return json.loads(http("POST", "/upload/image", body, {"Content-Type": f"multipart/form-data; boundary={b}"}))["name"]


def run_workflow(wf: dict) -> list[bytes]:
    pid = json.loads(http("POST", "/prompt", json.dumps({"prompt": wf}).encode(),
                          {"Content-Type": "application/json"}))["prompt_id"]
    while True:
        hist = json.loads(http("GET", f"/history/{pid}"))
        if pid in hist:
            break
        time.sleep(0.5)
    st = hist[pid]["status"]
    if st.get("status_str") != "success":
        raise RuntimeError(f"generation failed: {json.dumps(st)[:1500]}")
    out = []
    for o in hist[pid]["outputs"].values():
        for im in o.get("images", []):
            out.append(http("GET", f"/view?filename={im['filename']}&subfolder={im['subfolder']}&type={im['type']}"))
    return out


# ----------------------------------------------------------------------------- generation

def move_plan(move: str) -> dict:
    if move not in MOVES["moves"]:
        sys.exit(f"unknown move '{move}'. Known: {', '.join(MOVES['moves'])}")
    return MOVES["moves"][move]


@contextlib.contextmanager
def locked(name: str = "state"):
    """Serialize read-modify-write of shared files (several agents run in parallel)."""
    if fcntl is None:
        yield
        return
    with open(WORK / f".{name}.lock", "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def load_picks() -> dict:
    return json.loads(PICKS.read_text()) if PICKS.exists() else {}


def same_map(plan: dict) -> dict[int, int]:
    return {int(k): int(v) for k, v in plan.get("same", {}).items()}


def picked_path(move: str, frame: int, picks: dict) -> Path | None:
    plan = move_plan(move)
    frame = same_map(plan).get(frame, frame)
    k = picks.get(move, {}).get(str(frame))
    return GENERATED / move / f"f{frame}_c{k}.png" if k else None


def references(move: str, frame: int, picks: dict) -> tuple[list[tuple[str, Path]], list[int]]:
    """Image 2/3 for this frame, and the frames whose picks are still missing."""
    if frame == 1:
        return [], []
    if frame in KEYFRAMES:
        p = picked_path(move, 1, picks)
        return ([("prev", p)], []) if p else ([], [1])
    # in-between: needs the keyframes on both sides picked.
    # image 2 = closest picked frame before (e.g. f4 for f5 if already picked, else f3);
    # image 3 = closest picked frame after (the next keyframe unless an in-between there is picked).
    key_before = max(k for k in KEYFRAMES if k < frame)
    key_after = min(k for k in KEYFRAMES if k > frame)
    missing = [k for k in (key_before, key_after) if not picked_path(move, k, picks)]
    if missing:
        return [], missing
    before = next(f for f in range(frame - 1, key_before - 1, -1) if picked_path(move, f, picks))
    after = next(f for f in range(frame + 1, key_after + 1) if picked_path(move, f, picks))
    return [("prev", picked_path(move, before, picks)), ("next", picked_path(move, after, picks))], []


DEFAULT_QUALITY = "fast"  # 4-step Lightning ~28 s/image; "hq8" (~49 s) gave no visible gain at 181 px
QUALITY = {
    # name: (lora file or None, steps, cfg)
    "fast": ("Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors", 4, 1.0),
    "hq8": ("Qwen-Image-Edit-2511-Lightning-8steps-V1.0-bf16.safetensors", 8, 1.0),
    "full": (None, 40, 4.0),
}


NEGATIVE_FULL = {"class_type": "TextEncodeQwenImageEditPlus", "_meta": {"title": "negative_prompt"},
                 "inputs": {"clip": ["2", 0], "vae": ["3", 0], "image1": ["13", 0], "image2": ["11", 0],
                            "image3": ["12", 0], "prompt": ""}}


def apply_quality(wf: dict, quality: str) -> dict:
    lora, steps, cfg = QUALITY[quality]
    if cfg != 1.0 and wf["21"]["class_type"] == "ConditioningZeroOut":
        # real CFG needs a real negative; with cfg 1 the negative is ignored, so it is zeroed for speed
        wf["21"] = json.loads(json.dumps(NEGATIVE_FULL))
    if lora:
        wf["6"]["inputs"]["lora_name"] = lora
    else:
        del wf["6"]
        wf["31"]["inputs"]["model"] = ["5", 0]
    wf["31"]["inputs"]["steps"] = steps
    wf["31"]["inputs"]["cfg"] = cfg
    return wf


def seed_for(move: str, k: int) -> int:
    """Same seed family per move: candidate k uses the same seed on every frame."""
    return (zlib.crc32(move.encode()) % 900_000 + 100_000) * 100 + k


def on_green(rgba: Image.Image, size: int = GEN_SIZE) -> Image.Image:
    bg = Image.new("RGBA", rgba.size, (0, 255, 0, 255))
    bg.alpha_composite(rgba)
    return bg.convert("RGB").resize((size, size), Image.NEAREST)


def build_prompt(plan: dict, frame: int, refs: list[tuple[str, Path]], pose_guide: bool) -> str:
    pose = plan["poses"][frame - 1]
    if pose.startswith("same,"):
        # 'same, ...' means: frame 1's pose with this change (frame 1 is image 2 for keyframes)
        pose = f"{plan['poses'][0]}; change: {pose[len('same,'):].strip()}"
    lines = ["Image 1 is the character reference. Same calico tabby cat: identical pixel-art style, "
             "colours, markings and scale. No dark outline around the cat."]
    kinds = [k for k, _ in refs]
    if "prev" in kinds:
        lines.append("Image 2 is an earlier frame of the same animation: keep the same size and position, "
                     "change only the pose.")
    if "next" in kinds:
        lines.append("Image 3 is the following animation frame: the pose must sit between image 2 and image 3.")
    elif pose_guide:
        lines.append(f"Image {2 + len(refs)} is a pose guide: match its body pose only, not its style.")
    framing = plan.get("framing", "Full body, centered, nothing cropped, feet on the same ground line.")
    lines.append(f"Pose: {pose}. Facing right, three-quarter view like image 1. {framing} Flat solid #00FF00 green background, "
                 "no shadow, no text, no props unless stated.")
    return " ".join(lines)


def ready_frames(move: str, picks: dict) -> list[int]:
    plan = move_plan(move)
    same = same_map(plan)
    done = {int(p.stem.split("_")[0][1:]) for p in (GENERATED / move).glob("f*_c*.png")}
    out = []
    for f in (*KEYFRAMES, *INBETWEENS):
        if f in same or f in done or str(f) in picks.get(move, {}):
            continue
        _, missing = references(move, f, picks)
        if not missing:
            out.append(f)
    return out


def cmd_gen(args) -> None:
    plan = move_plan(args.move)
    picks = load_picks()
    same = same_map(plan)
    frames = [int(x) for x in args.frames.split(",")] if args.frames else ready_frames(args.move, picks)
    if not frames:
        print(f"{args.move}: nothing ready to generate. Run `status {args.move}` to see which picks are missing.")
        return
    template = json.loads(WORKFLOW.read_text())
    ref_row, ref_n = plan["ref"]
    ref_img = Image.open(SOURCE / ref_row / f"{ref_n}.png")
    ref_name = upload(on_green(ref_img), f"deskat_ref_{ref_row}_{ref_n}.png")
    outdir = Path(args.outdir) if getattr(args, "outdir", None) else GENERATED / args.move
    outdir.mkdir(parents=True, exist_ok=True)
    quality = getattr(args, "quality", None) or DEFAULT_QUALITY

    for f in sorted(frames, key=lambda x: (x not in KEYFRAMES, x)):
        if f in same:
            print(f"  f{f}: copied from frame {same[f]}, not generated")
            continue
        refs, missing = references(args.move, f, picks)
        if missing:
            print(f"  f{f}: skipped, pick frame(s) {missing} first")
            continue
        guide = POSES / args.move / f"{f}.png"
        use_guide = guide.exists() and not any(k == "next" for k, _ in refs)
        prompt = build_prompt(plan, f, refs, use_guide)

        wf = apply_quality(json.loads(json.dumps(template)), quality)
        wf["10"]["inputs"]["image"] = ref_name
        slots = [("11", "image2"), ("12", "image3")]
        images = [p for _, p in refs] + ([guide] if use_guide else [])
        for (nid, inp), p in zip(slots, images):
            wf[nid]["inputs"]["image"] = upload(Image.open(p).convert("RGB"), f"deskat_{args.move}_{p.stem}_{nid}.png")
        for nid, inp in slots[len(images):]:
            del wf[nid]
            for enc in ("20", "21"):
                wf[enc]["inputs"].pop(inp, None)
        wf["20"]["inputs"]["prompt"] = prompt
        wf["33"]["inputs"]["filename_prefix"] = f"deskat/{args.move}_f{f}"

        existing = [int(p.stem.split("_c")[1]) for p in outdir.glob(f"f{f}_c*.png")]
        start = max(existing, default=0) + 1
        seeds = [int(x) for x in args.seeds.split(",")] if getattr(args, "seeds", None) else range(start, start + args.n)
        for k in seeds:
            wf["31"]["inputs"]["seed"] = seed_for(args.move, k)
            t0 = time.time()
            (data,) = run_workflow(wf)
            (outdir / f"f{f}_c{k}.png").write_bytes(data)
            (outdir / f"f{f}_c{k}.json").write_text(json.dumps({
                "move": args.move, "frame": f, "candidate": k, "seed": seed_for(args.move, k),
                "prompt": prompt, "image1": f"{ref_row}/{ref_n}", "quality": quality,
                "image2": str(images[0].relative_to(HERE)) if images else None,
                "image3": str(images[1].relative_to(HERE)) if len(images) > 1 else None,
            }, indent=1))
            print(f"  {args.move} f{f} c{k} [{quality}]: {time.time() - t0:.1f}s")
    if not getattr(args, "outdir", None):
        cmd_sheet(argparse.Namespace(move=args.move))


# ----------------------------------------------------------------------------- normalization

def key_green(rgb: np.ndarray) -> np.ndarray:
    """RGBA from a generated image: remove the #00FF00 background, green shadows, enclosed green pockets
    and green fringe. The cat's green eyes survive: they are enclosed, small and far from pure #00FF00."""
    x = rgb.astype(int)
    r, g, b = x[..., 0], x[..., 1], x[..., 2]
    dist = np.sqrt(r ** 2 + (255 - g) ** 2 + b ** 2)
    greenish = (dist < GREEN_TOL) | ((g > 120) & (g - np.maximum(r, b) > 60))
    shadow = (g - np.maximum(r, b) > 25) & (g > 40)          # dark green drop shadows (any brightness)
    bg = edge_connected(greenish | shadow)
    # enclosed pockets of background (e.g. between paw and face, inside a tail curl)
    # (measured: leftover pockets average ~46 from #00FF00, the cat's eyes 159+)
    lab, n = ndi.label(~bg & (dist < 120))
    if n:
        mean_d = ndi.mean(dist, lab, range(1, n + 1))
        sizes = ndi.sum(np.ones_like(dist), lab, range(1, n + 1))
        bg |= np.isin(lab, [i + 1 for i in range(n) if mean_d[i] < 90 and sizes[i] >= 4])
    alpha = ~bg
    # fringe: green-dominant pixels on the silhouette edge (2 passes)
    for _ in range(2):
        edge = alpha & ndi.binary_dilation(~alpha)
        fringe = edge & (g > np.maximum(r, b) + 15)
        alpha &= ~fringe
    alpha = keep_main_components(alpha)
    out = np.dstack([rgb, np.where(alpha, 255, 0).astype(np.uint8)])
    out[~alpha, :3] = 0
    return out


def ref_info(plan: dict) -> dict:
    meta = json.loads((SOURCE / "meta.json").read_text())
    row, n = plan["ref"]
    f = meta["frames"][f"{row}/{n}"]
    return {"bbox": f["bbox"], "area": f["area"], "baseline": meta["rows"][row]["baseline"]}


def scale_rgba(rgba: np.ndarray, s: float) -> np.ndarray:
    """Area-average downscale with premultiplied alpha (no dark fringe), alpha thresholded at 50%.
    The palette lock afterwards removes every in-between colour this creates."""
    h, w = rgba.shape[:2]
    size = (max(1, round(w * s)), max(1, round(h * s)))
    method = Image.BOX if s < 1 else Image.NEAREST
    a = rgba[..., 3].astype(np.float32) / 255
    ch = [np.asarray(Image.fromarray(rgba[..., i].astype(np.float32) * a, "F").resize(size, method)) for i in range(3)]
    aa = np.asarray(Image.fromarray(a, "F").resize(size, method))
    rgb = np.stack(ch, -1) / np.maximum(aa[..., None], 1e-6)
    opaque = aa >= 0.5
    out = np.dstack([np.clip(rgb, 0, 255).round().astype(np.uint8), np.where(opaque, 255, 0).astype(np.uint8)])
    out[~opaque, :3] = 0
    return out


def finish_pixels(rgba: np.ndarray, pal) -> np.ndarray:
    """At sheet resolution: strip any dark outline, then lock to the source palette."""
    out = peel_outline(rgba)
    a = out[..., 3] > 0
    a = keep_main_components(a)
    out[~a] = 0
    mapped, _ = nearest_palette(out[a][:, :3], *pal)
    out[a, :3] = mapped
    return out


def place(frames: list[np.ndarray], anchor: str, ref: dict, anchor_frame: int = 0, snap_feet: bool = False):
    """Paste scaled frames into 181x181 cells with one shared offset (keeps relative motion)."""
    bb = bbox(frames[anchor_frame][..., 3] > 0)
    rb = ref["bbox"]
    dx = (rb[0] + rb[2]) // 2 - (bb[0] + bb[2]) // 2
    if anchor == "top":
        dy = 0 - bb[1]
    elif anchor == "center":
        dy = CELL // 2 - (bb[1] + bb[3]) // 2
    else:
        dy = ref["baseline"] - bb[3]
    cells, clipped = [], []
    for fr in frames:
        fdy = dy
        if snap_feet and anchor == "feet":
            fdy = ref["baseline"] - bbox(fr[..., 3] > 0)[3]
        cell = Image.new("RGBA", (CELL, CELL), (0, 0, 0, 0))
        im = Image.fromarray(fr)
        cell.paste(im, (dx, fdy), im)
        c = np.asarray(cell)
        clipped.append(int((fr[..., 3] > 0).sum() - (c[..., 3] > 0).sum()))
        cells.append(c)
    return cells, clipped


def normalize_frames(paths: list[Path], plan: dict, scale_override: float = 1.0, snap_feet: bool = False):
    pal = load_palette()
    ref = ref_info(plan)
    keyed = [key_green(np.asarray(Image.open(p).convert("RGB"))) for p in paths]
    areas = np.array([(k[..., 3] > 0).sum() for k in keyed], dtype=float)
    # one scale per move: median of per-frame sqrt(area ratio), so relative sizes between frames survive
    s = float(np.median(np.sqrt(ref["area"] / np.maximum(areas, 1)))) * scale_override
    small = []
    for k in keyed:
        bb = bbox(k[..., 3] > 0)
        crop = k[bb[1]:bb[3], bb[0]:bb[2]]
        sc = scale_rgba(crop, s)
        # keep each frame's position relative to the 1024 canvas
        canvas = np.zeros((round(GEN_SIZE * s) + 2, round(GEN_SIZE * s) + 2, 4), np.uint8)
        y0, x0 = round(bb[1] * s), round(bb[0] * s)
        canvas[y0:y0 + sc.shape[0], x0:x0 + sc.shape[1]] = sc
        small.append(finish_pixels(canvas, pal))
    cells, clipped = place(small, plan.get("anchor", "feet"), ref, snap_feet=snap_feet)
    return cells, {"scale": s, "clipped": clipped}


# ----------------------------------------------------------------------------- contact sheet

def font(size: int):
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def checker(w: int, h: int, n: int = 8) -> Image.Image:
    a = (np.indices((h, w)) // n).sum(0) % 2
    v = np.where(a[..., None], 70, 90).astype(np.uint8)
    return Image.fromarray(np.dstack([v, v, v + 8, np.full_like(v, 255)]))


def cmd_sheet(args) -> None:
    plan = move_plan(args.move)
    picks = load_picks().get(args.move, {})
    outdir = GENERATED / args.move
    T, S, PAD, LBL = 220, CELL, 10, 26
    rows = []
    maxc = 0
    only = [int(x) for x in args.frames.split(",")] if getattr(args, "frames", None) else range(1, FRAMES + 1)
    for f in only:
        cands = sorted(outdir.glob(f"f{f}_c*.png"), key=lambda p: int(p.stem.split("_c")[1]))
        rows.append((f, cands))
        maxc = max(maxc, len(cands))
    ncols = 1 + max(maxc, 1)
    W = PAD + ncols * (T + PAD)
    H = PAD + len(rows) * (LBL + T + S + 2 * PAD)
    sheet = Image.new("RGBA", (W, H), (32, 32, 38, 255))
    d = ImageDraw.Draw(sheet)
    fnt, small = font(18), font(14)
    ref_row, ref_n = plan["ref"]
    ref_img = Image.open(SOURCE / ref_row / f"{ref_n}.png")
    same = same_map(plan)
    for i, (f, cands) in enumerate(rows):
        y = PAD + i * (LBL + T + S + 2 * PAD)
        pose = plan["poses"][f - 1]
        status = f"= frame {same[f]}" if f in same else (f"picked c{picks[str(f)]}" if str(f) in picks else "")
        d.text((PAD, y), f"frame {f}: {pose}   {status}", fill=(235, 235, 235), font=fnt)
        y += LBL
        # reference column: ref at gen scale + at final scale
        x = PAD
        sheet.alpha_composite(on_green(ref_img, T).convert("RGBA"), (x, y))
        d.text((x + 4, y + 4), f"ref {ref_row}/{ref_n}", fill=(0, 0, 0), font=small)
        cb = checker(S, S)
        cb.alpha_composite(ref_img)
        sheet.alpha_composite(cb, (x + (T - S) // 2, y + T + PAD))
        for j, p in enumerate(cands):
            x = PAD + (j + 1) * (T + PAD)
            k = int(p.stem.split("_c")[1])
            sheet.alpha_composite(Image.open(p).convert("RGBA").resize((T, T), Image.LANCZOS), (x, y))
            if picks.get(str(f)) == k:
                d.rectangle([x - 4, y - 4, x + T + 3, y + T + S + PAD + 3], outline=(255, 210, 0), width=4)
            d.rectangle([x, y, x + 34, y + 22], fill=(0, 0, 0))
            d.text((x + 4, y + 2), f"c{k}", fill=(255, 255, 255), font=fnt)
            # final-look preview: this candidate normalized on its own at sheet scale
            try:
                cells, _ = normalize_frames([p], plan)
                cb = checker(S, S)
                cb.alpha_composite(Image.fromarray(cells[0]))
                sheet.alpha_composite(cb, (x + (T - S) // 2, y + T + PAD))
            except Exception as e:  # keep the sheet usable even if one candidate fails to key
                d.text((x, y + T + PAD), f"normalize failed: {e}"[:40], fill=(255, 90, 90), font=small)
    CONTACT.mkdir(parents=True, exist_ok=True)
    out = CONTACT / (f"{args.move}.png" if not getattr(args, "frames", None) else f"{args.move}_f{args.frames.replace(',', '-')}.png")
    sheet.convert("RGB").save(out)
    print(f"contact sheet: {out}")


# ----------------------------------------------------------------------------- pick / status

def cmd_pick(args) -> None:
    plan = move_plan(args.move)
    vals = args.choices.split(",")
    if len(vals) != FRAMES:
        sys.exit(f"give {FRAMES} comma-separated values, '-' to leave a frame unchanged (e.g. 2,-,-,-,-,-)")
    with locked():
        picks = load_picks()
        mp = _apply_picks(picks, args, plan, vals)
        PICKS.write_text(json.dumps(picks, indent=1, sort_keys=True))
    _after_pick(args, plan, picks, mp)


def _apply_picks(picks, args, plan, vals):
    mp = picks.setdefault(args.move, {})
    by = picks.setdefault("_by", {}).setdefault(args.move, {})
    same = same_map(plan)
    for f, v in enumerate(vals, 1):
        if v in ("-", ""):
            continue
        if f in same:
            print(f"  f{f}: ignored, it is a copy of frame {same[f]}")
            continue
        if not (GENERATED / args.move / f"f{f}_c{int(v)}.png").exists():
            sys.exit(f"f{f}: candidate c{v} does not exist")
        mp[str(f)] = int(v)
        by[str(f)] = args.by
    return mp


def _after_pick(args, plan, picks, mp):
    same = same_map(plan)
    print(f"{args.move}: " + ", ".join(f"f{f}=c{mp[str(f)]}" for f in range(1, FRAMES + 1) if str(f) in mp))
    nxt = ready_frames(args.move, picks)
    print(f"  next: gen {args.move}" + (f" (frames {','.join(map(str, nxt))})" if nxt else " - nothing ready")
          if nxt else "  next: " + ("build " + args.move if all(str(f) in mp or f in same for f in range(1, 7)) else "waiting on candidates"))


def cmd_status(args) -> None:
    picks = load_picks()
    moves = [args.move] if args.move else list(MOVES["moves"])
    for m in moves:
        plan = move_plan(m)
        same = same_map(plan)
        cells = []
        for f in range(1, FRAMES + 1):
            n = len(list((GENERATED / m).glob(f"f{f}_c*.png")))
            p = picks.get(m, {}).get(str(f))
            cells.append(f"={same[f]}" if f in same else (f"c{p}" if p else (f"{n}?" if n else "·")))
        built = "built" if (ROWS / f"{m}.png").exists() else ""
        print(f"{m:14s} " + " ".join(f"{c:>4s}" for c in cells) + f"   ready: {ready_frames(m, picks) or '-'} {built}")
    print("legend: cN picked, N? N candidates waiting for a pick, =N copy of frame N, · nothing yet")


# ----------------------------------------------------------------------------- build

def animation_entry(move: str, plan: dict) -> dict:
    # Placeholder schema until the real animations.json format is confirmed.
    return {"id": move, "sheet": f"rows/{move}.png", "frames": FRAMES, "frameWidth": CELL, "frameHeight": CELL,
            "fps": plan.get("fps", 8), "loop": plan.get("loop", True), "placeholder": False}


def cmd_build(args) -> None:
    plan = move_plan(args.move)
    picks = load_picks()
    paths = []
    for f in range(1, FRAMES + 1):
        p = picked_path(args.move, f, picks)
        if not p:
            sys.exit(f"{args.move}: frame {f} has no pick yet")
        paths.append(p)
    cells, info = normalize_frames(paths, plan, args.scale, args.snap_feet)

    ROWS.mkdir(parents=True, exist_ok=True)
    PREVIEWS.mkdir(parents=True, exist_ok=True)
    row = Image.new("RGBA", (CELL * FRAMES, CELL), (0, 0, 0, 0))
    for i, c in enumerate(cells):
        row.paste(Image.fromarray(c), (i * CELL, 0))
    row.save(ROWS / f"{args.move}.png")

    gif = []
    for c in cells:
        bg = Image.new("RGBA", (CELL, CELL), (48, 48, 56, 255))
        bg.alpha_composite(Image.fromarray(c))
        gif.append(bg.resize((CELL * 2, CELL * 2), Image.NEAREST).convert("P", palette=Image.ADAPTIVE))
    dur = round(1000 / plan.get("fps", 8))
    durations = [dur] * FRAMES if plan.get("loop", True) else [dur] * (FRAMES - 1) + [dur * 4]
    gif[0].save(PREVIEWS / f"{args.move}.gif", save_all=True, append_images=gif[1:], duration=durations, loop=0)

    with locked():
        patch = json.loads(PATCH.read_text()) if PATCH.exists() else {}
        patch[args.move] = animation_entry(args.move, plan)
        PATCH.write_text(json.dumps(patch, indent=1, sort_keys=True))

    # QA: silhouette area jumps between neighbours
    areas = [int((c[..., 3] > 0).sum()) for c in cells]
    flags = []
    loop = plan.get("loop", True)
    for i in range(FRAMES):
        nbrs = [j for j in (i - 1, i + 1) if 0 <= j < FRAMES or loop]
        for j in nbrs:
            j %= FRAMES
            jump = abs(areas[i] - areas[j]) / max(areas[j], 1)
            if jump > 0.15:
                flags.append(f"frame {i + 1} vs {j + 1}: area {areas[i]} vs {areas[j]} ({jump:+.0%})")
    for i, c in enumerate(info["clipped"]):
        if c:
            flags.append(f"frame {i + 1}: {c} px clipped by the cell edge (try --scale <1)")
    section = [f"## {args.move}", "",
               f"- picks: {', '.join(p.stem for p in paths)}",
               f"- scale applied: {info['scale']:.4f} (override x{args.scale})",
               f"- areas: {areas}",
               "- flags: " + ("none" if not flags else ""), *[f"  - {x}" for x in dict.fromkeys(flags)], ""]
    write_qa_section(args.move, section)
    print(f"row: {ROWS / (args.move + '.png')}\ngif: {PREVIEWS / (args.move + '.gif')}")
    print(f"scale {info['scale']:.4f}; areas {areas}; " + (f"{len(set(flags))} flag(s), see QA.md" if flags else "no flags"))


def write_qa_section(key: str, section: list[str]) -> None:
    with locked():
        old = QA.read_text() if QA.exists() else "# QA report\n\n"
        parts = [p for p in old.split("\n## ") if p and not p.startswith(f"{key}\n")]
        head = parts[0] if parts and parts[0].startswith("# QA") else "# QA report\n\n"
        rest = [p for p in parts if not p.startswith("# QA")]
        QA.write_text(head.rstrip() + "\n\n" + "".join("## " + p.rstrip() + "\n\n" for p in rest) + "\n".join(section))


# ----------------------------------------------------------------------------- props

PROPS = json.loads((CONFIG / "props.json").read_text())["props"]
PROPS_OUT = PROP_WORK / "built"
PROP_STYLE_REF = ("idle", 1)


def prop_plan(name: str) -> dict:
    if name not in PROPS:
        sys.exit(f"unknown prop '{name}'. Known: {', '.join(PROPS)}")
    return PROPS[name]


def prop_dir(name: str) -> Path:
    return PROP_WORK / "candidates" / name


def prop_pick_path(name: str, frame: int, picks: dict) -> Path | None:
    k = picks.get("_props", {}).get(name, {}).get(str(frame))
    return prop_dir(name) / f"f{frame}_c{k}.png" if k else None


def cmd_prop_gen(args) -> None:
    """Image 1 = blank green canvas (the edit target); image 2 = the picked earlier frame (bowl: full -> empty)."""
    plan = prop_plan(args.name)
    picks = load_picks()
    quality = getattr(args, "quality", None) or DEFAULT_QUALITY
    template = json.loads(WORKFLOW.read_text())
    blank = upload(Image.new("RGB", (GEN_SIZE, GEN_SIZE), (0, 255, 0)), "deskat_blank_green.png")
    frames = [int(x) for x in args.frames.split(",")] if args.frames else range(1, len(plan["frames"]) + 1)
    out = prop_dir(args.name)
    out.mkdir(parents=True, exist_ok=True)
    for f in frames:
        what = plan["frames"][f - 1]
        if what.startswith("rotate:"):
            print(f"  f{f}: derived from frame 1 by rotation at build time")
            continue
        prev = prop_pick_path(args.name, 1, picks) if f > 1 else None
        if f > 1 and not prev:
            print(f"  f{f}: pick frame 1 first")
            continue
        notext = "" if plan.get("allow_text") else ", no text"
        # The cat as a style image takes over the edit (measured: it keeps drawing the cat), so the style
        # is described in text only. Image 2 = the picked earlier state of this prop, if any.
        prompt = (f"Image 1 is an empty green canvas. Draw on it only {plan['desc']}: {what}. "
                  + ("Image 2 is the same object in an earlier state: keep its exact size, position and design. " if prev else "")
                  + "Style: crisp chunky pixel art like a cozy desktop-pet game sprite, large square pixels, flat "
                  "warm colours, clean dark outline, no blur, no gradients. The object is large and centered, "
                  f"nothing cropped. Keep the flat solid pure #00FF00 green background, no shadow{notext}.")
        wf = apply_quality(json.loads(json.dumps(template)), quality)
        wf["10"]["inputs"]["image"] = blank
        drop = [("12", "image3")]
        if prev:
            wf["11"]["inputs"]["image"] = upload(Image.open(prev).convert("RGB"), f"deskat_prop_{args.name}_prev.png")
        else:
            drop.append(("11", "image2"))
        for nid, inp in drop:
            del wf[nid]
            for enc in ("20", "21"):
                wf[enc]["inputs"].pop(inp, None)
        wf["20"]["inputs"]["prompt"] = prompt
        wf["33"]["inputs"]["filename_prefix"] = f"deskat/prop_{args.name}_f{f}"
        existing = [int(p.stem.split("_c")[1]) for p in out.glob(f"f{f}_c*.png")]
        start = max(existing, default=0) + 1
        for k in range(start, start + args.n):
            seed = seed_for("prop_" + args.name, k)
            wf["31"]["inputs"]["seed"] = seed
            t0 = time.time()
            (data,) = run_workflow(wf)
            (out / f"f{f}_c{k}.png").write_bytes(data)
            (out / f"f{f}_c{k}.json").write_text(json.dumps({"prop": args.name, "frame": f, "candidate": k,
                                                              "seed": seed, "prompt": prompt, "quality": quality}, indent=1))
            print(f"  prop {args.name} f{f} c{k} [{quality}]: {time.time() - t0:.1f}s")
    cmd_prop_sheet(args)


PROP_ART_PX = 2   # v2: props drawn with 2-px art pixels and their dark outline (0 = v1 soft style)


def prop_process(path: Path, plan: dict) -> np.ndarray:
    """Key, crop, scale to target size, strip outline. Returns RGBA crop (no palette yet)."""
    k = key_green(np.asarray(Image.open(path).convert("RGB")))
    bb = bbox(k[..., 3] > 0)
    crop = k[bb[1]:bb[3], bb[0]:bb[2]]
    axis, px = plan["size"]
    s = px / (crop.shape[1] if axis == "w" else crop.shape[0])
    if PROP_ART_PX:   # v2 chunky style: keep the outline, snap to the cat's art-pixel grid
        small = scale_rgba(crop, s / PROP_ART_PX)
        small = np.asarray(Image.fromarray(small).resize((small.shape[1] * PROP_ART_PX, small.shape[0] * PROP_ART_PX),
                                                         Image.NEAREST))
        out = np.zeros((small.shape[0] + 4, small.shape[1] + 4, 4), np.uint8)
        out[2:-2, 2:-2] = small
    else:
        small = scale_rgba(crop, s)
        pad = np.zeros((small.shape[0] + 4, small.shape[1] + 4, 4), np.uint8)
        pad[2:-2, 2:-2] = small
        out = peel_outline(pad, depth=2)
    a = keep_main_components(out[..., 3] > 0, 0.05)
    out[~a] = 0
    return out


def quantize_own(frames: list[np.ndarray], k: int = 16) -> list[np.ndarray]:
    px = np.concatenate([f[f[..., 3] > 0][:, :3] for f in frames])
    k = min(k, len(np.unique(px, axis=0)))
    j, _ = kmeans_lab(srgb_to_lab(px), k)
    pal = np.array([px[j == i].mean(0) for i in range(k) if (j == i).any()]).round().astype(np.uint8)
    pal_lab = srgb_to_lab(pal)
    out = []
    for f in frames:
        f = f.copy()
        a = f[..., 3] > 0
        f[a, :3] = nearest_palette(f[a][:, :3], pal, pal_lab)[0]
        out.append(f)
    return out


def cmd_prop_sheet(args) -> None:
    plan = prop_plan(args.name)
    picks = load_picks().get("_props", {}).get(args.name, {})
    T, PAD = 260, 10
    rows = [(f, sorted(prop_dir(args.name).glob(f"f{f}_c*.png"), key=lambda p: int(p.stem.split("_c")[1])))
            for f in range(1, len(plan["frames"]) + 1)]
    ncols = max([len(c) for _, c in rows] + [1])
    W, H = PAD + ncols * (T + PAD), PAD + len(rows) * (26 + T + 110 + PAD)
    sheet = Image.new("RGBA", (W, H), (32, 32, 38, 255))
    d = ImageDraw.Draw(sheet)
    fnt = font(18)
    for i, (f, cands) in enumerate(rows):
        y = PAD + i * (26 + T + 110 + PAD)
        status = f"picked c{picks[str(f)]}" if str(f) in picks else ""
        d.text((PAD, y), f"{args.name} frame {f}: {plan['frames'][f - 1]}   {status}", fill=(235, 235, 235), font=fnt)
        y += 26
        for j, p in enumerate(cands):
            x = PAD + j * (T + PAD)
            k = int(p.stem.split("_c")[1])
            sheet.alpha_composite(Image.open(p).convert("RGBA").resize((T, T), Image.LANCZOS), (x, y))
            if picks.get(str(f)) == k:
                d.rectangle([x - 4, y - 4, x + T + 3, y + T + 104], outline=(255, 210, 0), width=4)
            d.rectangle([x, y, x + 34, y + 22], fill=(0, 0, 0))
            d.text((x + 4, y + 2), f"c{k}", fill=(255, 255, 255), font=fnt)
            try:
                small = Image.fromarray(quantize_own([prop_process(p, plan)])[0])
                cb = checker(T, 100)
                cb.alpha_composite(small, ((T - small.width) // 2, max(0, 100 - small.height) // 2))
                sheet.alpha_composite(cb, (x, y + T + 4))
            except Exception as e:
                d.text((x, y + T + 4), f"process failed: {e}"[:40], fill=(255, 90, 90), font=fnt)
    CONTACT.mkdir(parents=True, exist_ok=True)
    out = CONTACT / f"prop_{args.name}.png"
    sheet.convert("RGB").save(out)
    print(f"contact sheet: {out}")


def cmd_prop_pick(args) -> None:
    plan = prop_plan(args.name)
    vals = args.choices.split(",")
    if len(vals) != len(plan["frames"]):
        sys.exit(f"give {len(plan['frames'])} comma-separated values ('-' for rotated/unchanged frames)")
    with locked():
        picks = load_picks()
        mp = picks.setdefault("_props", {}).setdefault(args.name, {})
        by = picks.setdefault("_by", {}).setdefault("_prop_" + args.name, {})
        for f, v in enumerate(vals, 1):
            if v in ("-", ""):
                continue
            if not (prop_dir(args.name) / f"f{f}_c{int(v)}.png").exists():
                sys.exit(f"f{f}: candidate c{v} does not exist")
            mp[str(f)] = int(v)
            by[str(f)] = args.by
        PICKS.write_text(json.dumps(picks, indent=1, sort_keys=True))
    print(f"{args.name}: {mp}")


def cmd_prop_build(args) -> None:
    plan = prop_plan(args.name)
    picks = load_picks()
    raw = []
    for f, what in enumerate(plan["frames"], 1):
        if what.startswith("rotate:"):
            raw.append(("rotate", float(what.split(":")[1])))
            continue
        p = prop_pick_path(args.name, f, picks)
        if not p:
            sys.exit(f"{args.name}: frame {f} has no pick yet")
        raw.append(("img", prop_process(p, plan)))
    base = next(v for kind, v in raw if kind == "img")
    frames = []
    for kind, v in raw:
        if kind == "img":
            frames.append(v)
        else:
            frames.append(np.asarray(Image.fromarray(base).rotate(-v, resample=Image.NEAREST, expand=True)))
    frames = quantize_own(frames)
    PROPS_OUT.mkdir(parents=True, exist_ok=True)
    W = max(f.shape[1] for f in frames)
    H = max(f.shape[0] for f in frames)
    written = []
    if plan.get("layers"):
        f = frames[0]
        a = f[..., 3] > 0
        bb = bbox(a)
        cut = bb[1] + round((bb[3] - bb[1]) * args.split)
        front = f.copy()
        front[:cut] = 0
        for nm, im in (("back", f), ("front", front)):
            Image.fromarray(im).save(PROPS_OUT / f"{args.name}_{nm}.png")
            written.append(PROPS_OUT / f"{args.name}_{nm}.png")
    else:
        strip = Image.new("RGBA", (W * len(frames), H), (0, 0, 0, 0))
        for i, f in enumerate(frames):  # bottom-centre each frame in its slot
            im = Image.fromarray(f)
            strip.alpha_composite(im, (i * W + (W - im.width) // 2, H - im.height))
        strip.save(PROPS_OUT / f"{args.name}.png")
        written.append(PROPS_OUT / f"{args.name}.png")
    areas = [int((f[..., 3] > 0).sum()) for f in frames]
    write_qa_section(f"prop {args.name}", [
        f"## prop {args.name}", "",
        f"- frames: {len(frames)} ({', '.join(plan['frames'])}), slot {W}x{H}",
        f"- picks: {picks.get('_props', {}).get(args.name)}" + (f", split at {args.split:.2f}" if plan.get("layers") else ""),
        f"- areas: {areas}", ""])
    for w in written:
        print(f"wrote {w}")


def cmd_originals(args) -> None:
    """Re-export the 8 source rows without outline (rows/original_<id>.png); the sheet is untouched."""
    ROWS.mkdir(parents=True, exist_ok=True)
    for rid in MOVES["source_rows"]:
        row = Image.new("RGBA", (CELL * FRAMES, CELL), (0, 0, 0, 0))
        for n in range(1, FRAMES + 1):
            row.alpha_composite(Image.open(SOURCE / rid / f"{n}.png"), ((n - 1) * CELL, 0))
        row.save(ROWS / f"original_{rid}.png")
    full = Image.new("RGBA", (CELL * FRAMES, CELL * len(MOVES["source_rows"])), (0, 0, 0, 0))
    for r, rid in enumerate(MOVES["source_rows"]):
        full.alpha_composite(Image.open(ROWS / f"original_{rid}.png"), (0, r * CELL))
    full.save(ROWS / "original_sheet_no_outline.png")
    print(f"wrote {len(MOVES['source_rows'])} rows + {ROWS / 'original_sheet_no_outline.png'}")


# ----------------------------------------------------------------------------- all

def cmd_all(args) -> None:
    moves = [m for m, p in MOVES["moves"].items() if p.get("tier") == args.tier]
    picks = load_picks()
    for m in moves:
        ready = ready_frames(m, picks)
        if not ready:
            print(f"{m}: nothing ready (waiting for picks or already generated)")
            continue
        print(f"{m}: generating frames {ready}")
        cmd_gen(argparse.Namespace(move=m, frames=None, n=args.n))
    print("\nStopped for picks. Review contact_sheets/, then `pick <move> ...`.")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("slice"); p.add_argument("--colors", type=int, default=PALETTE_SIZE)
    p = sub.add_parser("gen"); p.add_argument("move"); p.add_argument("--frames"); p.add_argument("--n", type=int, default=4)
    p.add_argument("--quality", choices=list(QUALITY)); p.add_argument("--seeds", help=argparse.SUPPRESS)
    p.add_argument("--outdir", help=argparse.SUPPRESS)
    p = sub.add_parser("sheet"); p.add_argument("move"); p.add_argument("--frames", help="only these frame rows, e.g. 3,6")
    p = sub.add_parser("pick"); p.add_argument("move"); p.add_argument("choices"); p.add_argument("--by", default="you")
    p = sub.add_parser("build"); p.add_argument("move"); p.add_argument("--scale", type=float, default=1.0)
    p.add_argument("--snap-feet", action="store_true", help="put every frame's feet on the baseline")
    p = sub.add_parser("all"); p.add_argument("--tier", type=int, default=1); p.add_argument("--n", type=int, default=4)
    p = sub.add_parser("status"); p.add_argument("move", nargs="?")
    sub.add_parser("originals")
    p = sub.add_parser("prop-gen"); p.add_argument("name"); p.add_argument("--frames"); p.add_argument("--n", type=int, default=4)
    p.add_argument("--quality", choices=list(QUALITY))
    p = sub.add_parser("prop-sheet"); p.add_argument("name")
    p = sub.add_parser("prop-pick"); p.add_argument("name"); p.add_argument("choices"); p.add_argument("--by", default="you")
    p = sub.add_parser("prop-build"); p.add_argument("name")
    p.add_argument("--split", type=float, default=0.45, help="box: front layer starts at this fraction of the box height")
    a = ap.parse_args()
    {"slice": cmd_slice, "gen": cmd_gen, "sheet": cmd_sheet, "pick": cmd_pick, "build": cmd_build,
     "all": cmd_all, "status": cmd_status, "originals": cmd_originals, "prop-gen": cmd_prop_gen,
     "prop-sheet": cmd_prop_sheet, "prop-pick": cmd_prop_pick, "prop-build": cmd_prop_build}[a.cmd](a)


if __name__ == "__main__":
    main()

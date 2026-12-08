"""deskat v2: whole-move grid generation in the crisp chunky pixel-art style (reference/style_cat.png).

One generation = one 1632x1088 sheet holding all 6 frames of a move in a 3x2 grid. Each frame lives in a
544x544 square (= 3 x the 181-px sheet cell), so slicing back to 181-px cells is exact and keeps position.

Sets
  originals  the 8 rows of the original sheet, redrawn from text poses (ORIG_POSES)
  tier1/tier2  new moves from moves.json
Every move: image 1 = the style cat (or a posture base, see BASES) repeated in the 6 cells (exactly the approved groom test),
the prompt lists the 6 poses; the model changes only the pose per cell.

Commands
  gen <move> [--n 4]          queue N candidate sheets, slice them, write the contact sheet
  all <set> [--n 4]           gen for every move of a set (originals | tier1 | tier2)
  sheet <move>                contact sheet: candidate rows at 1x and 2x, labelled
  pick <move> 3 | 3,3,1,3,3,3 one sheet for all frames, or a sheet per frame   [--by agent]
  build <move>                palette lock -> work/cat/rows/<move>.png, work/cat/previews/<move>.gif, patch, QA
  palette                     build the shared palette from the built original rows
  status                      per move: candidates, pick, built

All outputs live under work/cat/.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as ndi

import augment as A

HERE = A.HERE
V2 = A.WORK / "cat"
CAND, CONTACT, ROWS, PREV = V2 / "candidates", V2 / "contact_sheets", V2 / "rows", V2 / "previews"
PICKS, PATCH, QA, PALETTE = V2 / "picks.json", V2 / "animations.patch.json", V2 / "QA.md", V2 / "palette.json"
STYLE = A.REF / "style_cat.png"

W, H, COLS, ROWS_N = 1632, 1088, 3, 2
SQ = 544                                   # one frame square = 3 x 181 (+1 px padding)
UP = 3                                     # 181 -> 543
CELL = A.CELL
POS = ["top-left", "top-middle", "top-right", "bottom-left", "bottom-middle", "bottom-right"]
ORIGINALS = A.MOVES["source_rows"]
ORIG_POSES = {   # the 8 rows of the original sheet, redrawn from text in the new style (same layout as the groom test)
    "idle": ["standing still on all four paws, relaxed, tail down", "same, ears slightly turned", "same, eyes half closed (blink)",
             "same, eyes closed (blink)", "same, eyes open again", "same as 1"],
    # Every walk frame names a lifted paw: "legs passing under the body" came back as the still standing base
    # (four paws planted) in 12 of 12 candidates. Head height and tail stay the same in all six frames.
    "walk": ["walking, right front leg reaching forward, left back leg stretched back, tail low behind (every walk frame "
             "has clearly different leg positions, never all four paws flat on the ground; the cat stays exactly as big as "
             "in image 1, and its tail stays low behind it in every frame, never raised or curled up)",
             "walking, left front paw lifted and bent, swinging forward, tail low behind",
             "walking, left front paw stepping down forward, right back paw lifted, tail low behind",
             "walking, left front leg reaching forward, right back leg stretched back, tail low behind",
             "walking, right front paw lifted and bent, swinging forward, tail low behind",
             "walking, right front paw stepping down forward, left back paw lifted, tail low behind"],
    "run": ["galloping, all four legs gathered under the body", "galloping, front legs reaching forward, back legs pushing off",
            "galloping, body fully stretched, airborne, front legs forward and back legs back",
            "galloping, front paws landing, back legs in the air", "galloping, back legs swinging forward under the body",
            "galloping, legs gathered again, about to push off"],
    # Side view in every frame, no left/right paw words (they flipped the cat), and the rump visibly lower in
    # frames 2-3: "standing, rear starting to lower" came back as the standing base in 12 of 12 candidates.
    "stand_to_sit": ["standing on all four paws, side view, head in profile facing right, tail low behind",
                     "side view facing right: hind legs bending, rump clearly lowered a third of the way to the ground, "
                     "front legs straight, back sloping down toward the tail",
                     "side view facing right: hind legs folded, rump halfway to the ground, front legs straight, "
                     "back sloping steeply down toward the tail",
                     "side view facing right: rump almost touching the ground, front legs straight, tail sweeping forward",
                     "sitting, side view facing right, tail wrapped around the paws",
                     "sitting upright, tail wrapped around the paws, side view, head in profile facing right"],
    "lie_down_to_sleep": ["lying chest down, head up, eyes open, paws tucked", "lying down, starting to curl, head turning",
                          "curled up, head resting on the paws, eyes half closed", "curled up asleep, eyes closed",
                          "curled up tighter, asleep", "curled up asleep, tail over the nose"],
    "jump": ["crouching low, ready to jump", "taking off, back legs extending, front paws lifting",
             "airborne, rising at an angle, front legs reaching forward, back legs trailing behind", "airborne at the top, body stretched flat",
             "landing, front paws touching down first", "landed, standing on all four paws, back to normal"],
    "sit_swat": ["sitting upright, side view, head in profile facing right", "sitting, right front paw lifting", "sitting, swatting forward, paw extended",
                 "sitting, paw stretched up high, claws out", "sitting, paw coming back down", "sitting upright, paw down"],
    "stretch": ["standing on all four paws", "front legs stretching forward, chest lowering", "play bow: chest low, rear up, eyes closed",
                "deep stretch, front legs fully extended, eyes closed",
                "rising from the stretch: all four paws still on the ground, front legs walking back under the body, back level, not jumping",
                "standing on all four paws, tail up"],
}


# ----------------------------------------------------------------------------- geometry

def origin(i: int) -> tuple[int, int]:
    return (i % COLS) * SQ, (i // COLS) * SQ


def blank() -> Image.Image:
    return Image.new("RGBA", (W, H), (0, 255, 0, 255))


def place_cell(grid: Image.Image, i: int, cell_rgba: Image.Image) -> None:
    x0, y0 = origin(i)
    grid.alpha_composite(cell_rgba.resize((CELL * UP, CELL * UP), Image.NEAREST), (x0, y0))


def slice_sheet(img: Image.Image) -> tuple[list[np.ndarray], list[str]]:
    """Key the green, assign every blob to the grid cell holding its centre, map each square to 181 px."""
    k = A.key_green(np.asarray(img.convert("RGB")))
    lab, n = ndi.label(k[..., 3] > 0, structure=np.ones((3, 3)))
    masks = [np.zeros((H, W), bool) for _ in range(6)]
    if n:
        centres = ndi.center_of_mass(np.ones_like(lab), lab, range(1, n + 1))
        sizes = ndi.sum(np.ones_like(lab), lab, range(1, n + 1))
        for i, ((cy, cx), sz) in enumerate(zip(centres, sizes), 1):
            if sz < 40:                    # specks
                continue
            c = min(int(cx // SQ), COLS - 1) + COLS * min(int(cy // SQ), ROWS_N - 1)
            masks[c] |= lab == i
    frames, notes = [], []
    for i, m in enumerate(masks):
        if not m.any():
            notes.append(f"f{i + 1}: empty")
            frames.append(np.zeros((CELL, CELL, 4), np.uint8))
            continue
        x0, y0 = origin(i)
        fr = k.copy()
        fr[~m] = 0
        win = fr[y0:y0 + CELL * UP, x0:x0 + CELL * UP]
        lost = int(m.sum() - (win[..., 3] > 0).sum())
        if lost > 50:
            notes.append(f"f{i + 1}: {lost} px outside its square")
        frames.append(A.scale_rgba(win, 1 / UP))
    return frames, notes


# ----------------------------------------------------------------------------- palette

def load_palette():
    if not PALETTE.exists():
        return None
    p = json.loads(PALETTE.read_text())
    rgb = np.array([[int(h[i:i + 2], 16) for i in (1, 3, 5)] for h in p["colors"]], dtype=np.uint8)
    return rgb, A.srgb_to_lab(rgb)


def lock(frames: list[np.ndarray]) -> list[np.ndarray]:
    pal = load_palette()
    if pal is None:
        return A.quantize_own(frames, 32)
    out = []
    for f in frames:
        f = f.copy()
        a = f[..., 3] > 0
        if a.any():
            f[a, :3] = A.nearest_palette(f[a][:, :3], *pal)[0]
        out.append(f)
    return out


def cmd_palette(args) -> None:
    px = []
    for r in ORIGINALS:
        p = ROWS / f"{r}.png"
        if not p.exists():
            sys.exit(f"build the original row '{r}' first")
        a = np.asarray(Image.open(p).convert("RGBA"))
        px.append(a[a[..., 3] > 0][:, :3])
    px = np.concatenate(px)
    rng = np.random.default_rng(0)
    sample = px[rng.choice(len(px), min(60000, len(px)), replace=False)]
    j, _ = A.kmeans_lab(A.srgb_to_lab(sample), args.colors)
    pal = np.array([sample[j == i].mean(0) for i in range(args.colors) if (j == i).any()]).round().astype(np.uint8)
    pal = pal[np.argsort(A.srgb_to_lab(pal)[:, 0])]
    _, de = A.nearest_palette(px, pal, A.srgb_to_lab(pal))
    PALETTE.write_text(json.dumps({"colors": ["#%02x%02x%02x" % tuple(c) for c in pal],
                                   "deltaE_mean": round(float(de.mean()), 2)}, indent=1))
    Image.fromarray(np.repeat(np.repeat(pal[None], 24, 0), 24, 1)).save(V2 / "palette.png")
    print(f"palette: {len(pal)} colours, mapping error dE mean {de.mean():.2f} -> {PALETTE}")


# ----------------------------------------------------------------------------- plans and prompts

def is_original(move: str) -> bool:
    return move in ORIGINALS


def plan_of(move: str) -> dict:
    if is_original(move):
        return {"set": "originals", "loop": move not in ("stand_to_sit", "lie_down_to_sleep", "jump"), "fps": 8,
                **({"same": {"6": 1}} if move == "idle" else {})}
    p = A.move_plan(move)
    return {**p, "set": f"tier{p.get('tier', 1)}"}


def moves_in(set_name: str) -> list[str]:
    if set_name == "originals":
        return list(ORIGINALS)
    t = int(set_name.replace("tier", ""))
    return [m for m, p in A.MOVES["moves"].items() if p.get("tier") == t]


BASES = {   # base cat per posture: None = the smoke-test cat; (move, sheet, frame) = a cell of a v2 candidate sheet
    "sit": ("stand_to_sit", 12, 6),   # the shared side-on sit (stand_to_sit frame 6); the style cat drew sits at ~1.25x idle
    "stand": ("idle", 8, 1),   # still, four paws down (walk c1 f3 leaked a raised paw)
    "lie": ("lie_down_to_sleep", 2, 1),
}
POSTURE = {
    "idle": "stand", "walk": "stand", "run": "stand", "stand_to_sit": "stand", "jump": "stand", "stretch": "stand",
    "lie_down_to_sleep": "sit", "sit_swat": "sit",
    "groom": "sit", "purr": "sit", "head_track": "sit", "bat_cursor": "sit", "knock_off": "sit", "sit_in_box": "sit",
    "loaf": "lie", "belly_up": "lie", "knead": "sit",
}   # everything else: stand
BASES.update({   # move-specific bases: a cell already in the hard posture, so the model only makes small changes
    "hang_ledge": ("hang", 2, 2), "climbing": ("climb", 1, 3), "crouch": ("pounce", 2, 1),
    "scruff": ("scruff_dangle", 13, 6),
})
POSTURE.update({"hang": "hang_ledge", "scruff_dangle": "scruff", "climb": "climbing", "stalk": "crouch"})


def base_cat(posture: str) -> tuple[Image.Image, int]:
    """(keyed RGBA cat at its 544-square scale, bottom margin)."""
    margin = round(SQ * 0.08)
    src = BASES[posture]
    if src is None:
        k = A.key_green(np.asarray(Image.open(STYLE).convert("RGB")))
        bb = A.bbox(k[..., 3] > 0)
        cat = Image.fromarray(k[bb[1]:bb[3], bb[0]:bb[2]])
        s = min((SQ - 2 * margin) / cat.width, (SQ - 2 * margin) / cat.height)
        return cat.resize((round(cat.width * s), round(cat.height * s)), Image.NEAREST), margin
    move, k, f = src
    sheet = Image.open(CAND / move / f"sheet_c{k}.png").convert("RGB")
    x0, y0 = origin(f - 1)
    sq = A.key_green(np.asarray(sheet.crop((x0, y0, x0 + SQ, y0 + SQ))))
    bb = A.bbox(sq[..., 3] > 0)
    return Image.fromarray(sq[bb[1]:bb[3], bb[0]:bb[2]]), max(margin, SQ - bb[3])


def style_grid(move: str = "") -> Image.Image:
    """The move's base cat (sitting, standing or lying) repeated in the 6 cells, same layout as the groom test."""
    cat, margin = base_cat(POSTURE.get(move, "stand"))
    g = blank()
    for i in range(6):
        x0, y0 = origin(i)
        g.alpha_composite(cat, (x0 + (SQ - cat.width) // 2, y0 + SQ - cat.height - margin))
    return g.convert("RGB")


def poses_of(move: str) -> list[str]:
    return ORIG_POSES[move] if is_original(move) else plan_of(move)["poses"]


def reference(move: str) -> tuple[Image.Image, list[Image.Image], str]:
    """(image 1 grid, extra images, prompt). Every move uses the same style grid; only the text changes."""
    plan = plan_of(move)
    raw = poses_of(move)
    poses = []
    for i, p in enumerate(raw):
        if p.startswith("same,"):   # same as the last fully described pose, with one change
            full = next(q for q in reversed(raw[:i]) if not q.startswith("same"))
            p = f"{full}; change: {p[5:].strip()}"
        elif p.startswith("same as"):
            p = raw[int(p.split()[-1]) - 1]
        poses.append(f"Frame {i + 1} ({POS[i]}): {p}.")
    framing = plan.get("framing", "Full body, staying inside its own cell.")
    prompt = ("Image 1 is a sprite sheet: a 3x2 grid with the same pixel-art calico tabby cat in each of the six "
              "cells. Turn it into a six-frame animation sheet. Keep the 3x2 grid, and in every cell keep the cat's "
              "identity, colours, markings, size and position, and exactly the same art style: crisp chunky pixel "
              "art with large square pixels, flat colours, clean dark outline, no blur, no gradients. Change only "
              "the pose, frame by frame: " + " ".join(poses) + f" Each cat faces right. A cat is a four-legged animal: unless a frame explicitly says otherwise, keep it on four "
              f"paws (or sitting / lying as described), never standing upright on its back legs like a person. {framing} "
              "Flat solid #00FF00 green background, no grid lines, no numbers, no text, no shadow, no props.")
    return style_grid(move), [], prompt


# ----------------------------------------------------------------------------- generation

def workflow(move: str, ref: Image.Image, extra: list[Image.Image], prompt: str) -> dict:
    wf = A.apply_quality(json.loads(A.WORKFLOW.read_text()), "fast")
    wf["10"]["inputs"]["image"] = A.upload(ref, f"deskat_v2_ref_{move}.png")
    wf["13"]["inputs"]["width"], wf["13"]["inputs"]["height"] = W, H
    slots = [("11", "image2"), ("12", "image3")]
    for (nid, _), im in zip(slots, extra):
        wf[nid]["inputs"]["image"] = A.upload(im, f"deskat_v2_{move}_{nid}.png")
    for nid, inp in slots[len(extra):]:
        del wf[nid]
        for enc in ("20", "21"):
            wf[enc]["inputs"].pop(inp, None)
    wf["20"]["inputs"]["prompt"] = prompt
    wf["33"]["inputs"]["filename_prefix"] = f"deskat_v2/{move}"
    return wf


def collect(pid: str) -> tuple[bytes, float]:
    while True:
        hist = json.loads(A.http("GET", f"/history/{pid}"))
        if pid in hist:
            break
        time.sleep(0.5)
    e = hist[pid]
    if e["status"].get("status_str") != "success":
        raise RuntimeError(json.dumps(e["status"])[:800])
    msgs = {m[0]: m[1].get("timestamp") for m in e["status"]["messages"]}
    im = next(i for o in e["outputs"].values() for i in o.get("images", []))
    return (A.http("GET", f"/view?filename={im['filename']}&subfolder={im['subfolder']}&type={im['type']}"),
            (msgs["execution_success"] - msgs["execution_start"]) / 1000)


def cmd_gen(args) -> None:
    move = args.move
    ref, extra, prompt = reference(move)
    out = CAND / move
    out.mkdir(parents=True, exist_ok=True)
    ref.save(out / "ref_grid.png")
    (out / "prompt.txt").write_text(prompt)
    wf = workflow(move, ref, extra, prompt)
    start = max([int(p.stem[7:]) for p in out.glob("sheet_c*.png")], default=0) + 1
    pids = {}
    for k in range(start, start + args.n):
        wf["31"]["inputs"]["seed"] = A.seed_for("v2_" + move, k)
        pids[k] = json.loads(A.http("POST", "/prompt", json.dumps({"prompt": wf}).encode(),
                                    {"Content-Type": "application/json"}))["prompt_id"]
    for k, pid in pids.items():
        data, dt = collect(pid)
        (out / f"sheet_c{k}.png").write_bytes(data)
        frames, notes = slice_sheet(Image.open(out / f"sheet_c{k}.png"))
        row = Image.new("RGBA", (CELL * 6, CELL), (0, 0, 0, 0))
        for i, f in enumerate(frames):
            row.paste(Image.fromarray(f), (i * CELL, 0))
        row.save(out / f"row_c{k}.png")
        (out / f"row_c{k}.json").write_text(json.dumps({"seed": A.seed_for("v2_" + move, k), "seconds": dt,
                                                         "notes": notes}, indent=1))
        print(f"  {move} c{k}: {dt:.1f}s  " + ("; ".join(notes) or "ok"))
    cmd_sheet(argparse.Namespace(move=move))


def cmd_all(args) -> None:
    for m in moves_in(args.set):
        print(f"{m}:")
        cmd_gen(argparse.Namespace(move=m, n=args.n_hard if m in HARD else args.n))


HARD = {"hang", "climb", "scruff_dangle", "belly_up", "tail_chase"}


# ----------------------------------------------------------------------------- review

def cands(move: str) -> list[int]:
    return sorted(int(p.stem[5:]) for p in (CAND / move).glob("row_c*.png"))


def cmd_sheet(args) -> None:
    move = args.move
    ks = cands(move)
    pick = load_picks().get(move)
    LBL, PAD = 22, 8
    Hh = PAD + len(ks) * (LBL + 2 * CELL + PAD) + (LBL + 2 * CELL + PAD)
    sheet = Image.new("RGBA", (PAD * 2 + CELL * 6 * 2, Hh), (32, 32, 38, 255))
    d = ImageDraw.Draw(sheet)
    f = A.font(16)
    y = PAD
    # reference row (what image 1 contained), for comparison
    ref = Image.open(CAND / move / "ref_grid.png").convert("RGB")
    refrow = Image.new("RGBA", (CELL * 6, CELL), (0, 0, 0, 0))
    for i in range(6):
        x0, y0 = origin(i)
        k = A.key_green(np.asarray(ref.crop((x0, y0, x0 + CELL * UP, y0 + CELL * UP)).convert("RGB")))
        refrow.paste(Image.fromarray(A.scale_rgba(k, 1 / UP)), (i * CELL, 0))
    for label, row in [("reference (image 1)", refrow)] + [(f"c{k}", Image.open(CAND / move / f"row_c{k}.png")) for k in ks]:
        notes = ""
        if label != "reference (image 1)":
            notes = "; ".join(json.loads((CAND / move / f"row_{label}.json").read_text())["notes"])
        mark = ""
        if pick and label.startswith("c"):
            used = [i + 1 for i, s in enumerate(pick["frames"]) if src(s, i)[0] == int(label[1:])]
            mark = f"  <- picked for frames {used}" if used else ""
        d.text((PAD, y), f"{move} {label}{mark}  {notes}", fill=(235, 235, 235), font=f)
        y += LBL
        bg = A.checker(CELL * 6, CELL)
        bg.alpha_composite(row)
        sheet.alpha_composite(bg.resize((CELL * 12, CELL * 2), Image.NEAREST), (PAD, y))
        for i in range(1, 6):
            d.line([(PAD + i * CELL * 2, y), (PAD + i * CELL * 2, y + CELL * 2)], fill=(20, 20, 24), width=2)
        y += 2 * CELL + PAD
    CONTACT.mkdir(parents=True, exist_ok=True)
    sheet.convert("RGB").save(CONTACT / f"{move}.png")
    print(f"contact sheet: {CONTACT / (move + '.png')}")


def load_picks() -> dict:
    return json.loads(PICKS.read_text()) if PICKS.exists() else {}


def src(v, i: int) -> tuple[int, int]:
    """(sheet, 0-based frame) of pick value v for frame index i. A trailing 'm' (e.g. "7.2m") mirrors the frame."""
    if isinstance(v, str):
        v = v.rstrip("m")
        if "." not in v:
            return int(v), i
        k, f = v.split(".")
        return int(k), int(f) - 1
    return int(v), i


def cmd_pick(args) -> None:
    ks = set(cands(args.move))
    # each value: sheet k (its frame at the same position) or "k.f" (frame f of sheet k, any position)
    vals = [v if ("." in v or v.endswith("m")) else int(v) for v in args.choice.split(",")]
    frames = vals * 6 if len(vals) == 1 else vals
    if len(frames) != 6 or not {src(v, 0)[0] for v in frames} <= ks:
        sys.exit(f"give one sheet number or six (k or k.f); available: {sorted(ks)}")
    with A.locked("v2"):
        p = load_picks()
        p[args.move] = {"frames": frames, "by": args.by}
        V2.mkdir(parents=True, exist_ok=True)
        PICKS.write_text(json.dumps(p, indent=1, sort_keys=True))
    print(f"{args.move}: frames from sheets {frames} (by {args.by})")


# ----------------------------------------------------------------------------- alignment
# The model drifts cells: the bottom row of a grid comes out 10-26 px (cell scale) higher than the top row and
# columns squeeze toward the centre by a few px. Undo it so loops don't twitch and moves share one baseline.

BASELINE = 160        # feet row in the 181 cell, shared by every grounded move
CENTER_X = CELL // 2  # body centre of mass column, shared by every move
ALIGN = {             # mode per move; default "feet" (each frame's feet on BASELINE)
    "jump": ("rows", [1, 6]), "startle": ("rows", [1, 5, 6]), "pounce": ("rows", [1, 4, 5, 6]),
    "run": ("rows", [1, 2, 3, 4, 5, 6]), "zoomies": ("rows", [1, 2, 3, 5, 6]),
    "tail_chase": ("rows", [1, 2, 4, 5, 6]),
    "hang": ("top", None), "scruff_dangle": ("top", None), "climb": ("center", None), "peek": ("edge", None),
}


def _body(f: np.ndarray, r: int) -> np.ndarray:
    a = f[..., 3] > 0
    b = ndi.binary_opening(a, structure=np.ones((r, r)))
    return b if b.any() else a


def _bottom(f: np.ndarray) -> int:
    return int(np.nonzero(_body(f, 5).any(1))[0].max())


def _shift(f: np.ndarray, dx: int, dy: int) -> tuple[np.ndarray, int]:
    out = np.zeros_like(f)
    h, w = f.shape[:2]
    ys, xs = slice(max(0, -dy), min(h, h - dy)), slice(max(0, -dx), min(w, w - dx))
    yd, xd = slice(max(0, dy), min(h, h + dy)), slice(max(0, dx), min(w, w + dx))
    out[yd, xd] = f[ys, xs]
    return out, int((f[..., 3] > 0).sum() - (out[..., 3] > 0).sum())


def align(move: str, frames: list[np.ndarray], sources: list[np.ndarray]) -> tuple[list[np.ndarray], list[str]]:
    """frames[i] came from the full 6-frame row sources[i] (its own grid), used to measure that grid's row drift."""
    mode, grounded = ALIGN.get(move, ("feet", None))
    dys = [0] * 6
    if mode == "feet":
        dys = [BASELINE - _bottom(f) for f in frames]
    elif mode == "rows":
        for i in range(6):
            src = [sources[i][:, j * CELL:(j + 1) * CELL] for j in range(6)]
            top = [_bottom(src[g - 1]) for g in grounded if g <= 3]
            bot = [_bottom(src[g - 1]) for g in grounded if g > 3]
            drift = int(np.median(top) - np.median(bot)) if top and bot else 0
            dys[i] = drift if i >= 3 else 0
        ground = [_bottom(frames[g - 1]) + dys[g - 1] for g in grounded]
        lift = BASELINE - int(np.median(ground))
        dys = [d + lift for d in dys]
    elif mode == "top":
        tops = [int(np.nonzero(_body(f, 5).any(1))[0].min()) for f in frames]
        dys = [int(np.median(tops)) - t for t in tops]
    elif mode == "center":
        cys = [int(round(ndi.center_of_mass(_body(f, 9))[0])) for f in frames]
        dys = [CELL // 2 - c for c in cys]
    elif mode == "edge":
        dys = [CELL - 1 - int(np.nonzero((f[..., 3] > 0).any(1))[0].max()) for f in frames]
    # One dx for the whole row (frame 0 = the pose that connects to stand/sit on CENTER_X): per-frame
    # re-centring cancelled the drawn body sway and made the cat slide (docs/MOTION.md §4).
    dx = CENTER_X - int(round(ndi.center_of_mass(_body(frames[0], 9))[1]))
    out, notes = [], []
    for i, f in enumerate(frames):
        g, lost = _shift(f, dx, dys[i])
        if lost:
            notes.append(f"frame {i + 1}: {lost} px clipped by alignment (dx {dx}, dy {dys[i]})")
        out.append(g)
    return out, notes


# ----------------------------------------------------------------------------- build

def cmd_build(args) -> None:
    move = args.move
    pick = load_picks().get(move)
    if not pick:
        sys.exit(f"{move}: no pick yet")
    srcs = [src(v, i) for i, v in enumerate(pick["frames"])]
    rows = {k: np.asarray(Image.open(CAND / move / f"row_c{k}.png").convert("RGBA")) for k, _ in srcs}
    frames = [rows[k][:, f * CELL:(f + 1) * CELL].copy() for k, f in srcs]
    frames = [fr[:, ::-1].copy() if isinstance(v, str) and v.endswith("m") else fr
              for fr, v in zip(frames, pick["frames"])]
    frames, align_notes = align(move, frames, [rows[k] for k, _ in srcs])
    for dst, orig in plan_of(move).get("same", {}).items():   # exact copies close loops cleanly
        frames[int(dst) - 1] = frames[int(orig) - 1].copy()
    frames = lock(frames)
    plan = plan_of(move)
    ROWS.mkdir(parents=True, exist_ok=True)
    PREV.mkdir(parents=True, exist_ok=True)
    row = Image.new("RGBA", (CELL * 6, CELL), (0, 0, 0, 0))
    for i, f in enumerate(frames):
        row.paste(Image.fromarray(f), (i * CELL, 0))
    row.save(ROWS / f"{move}.png")
    gif = []
    for f in frames:
        bg = Image.new("RGBA", (CELL, CELL), (48, 48, 56, 255))
        bg.alpha_composite(Image.fromarray(f))
        gif.append(bg.resize((CELL * 2, CELL * 2), Image.NEAREST).convert("P", palette=Image.ADAPTIVE))
    dur = round(1000 / plan.get("fps", 8))
    gif[0].save(PREV / f"{move}.gif", save_all=True, append_images=gif[1:], loop=0,
                duration=[dur] * 6 if plan.get("loop", True) else [dur] * 5 + [dur * 4])
    areas = [int((f[..., 3] > 0).sum()) for f in frames]
    flags = list(align_notes)
    for i in range(6):
        if areas[i] == 0:
            flags.append(f"frame {i + 1} is empty")
        for j in (i - 1, i + 1):
            if not 0 <= j < 6 and not plan.get("loop", True):
                continue
            j %= 6
            if areas[j] and abs(areas[i] - areas[j]) / areas[j] > 0.15:
                flags.append(f"frame {i + 1} vs {j + 1}: area {areas[i]} vs {areas[j]}")
    with A.locked("v2"):
        patch = json.loads(PATCH.read_text()) if PATCH.exists() else {}
        patch[move] = {"id": move, "sheet": f"rows/{move}.png", "frames": 6, "frameWidth": CELL,
                       "frameHeight": CELL, "fps": plan.get("fps", 8), "loop": plan.get("loop", True),
                       "placeholder": False}
        PATCH.write_text(json.dumps(patch, indent=1, sort_keys=True))
        qa = json.loads((V2 / "qa.json").read_text()) if (V2 / "qa.json").exists() else {}
        qa[move] = {"picks": pick, "areas": areas, "flags": sorted(set(flags)),
                    "palette": "shared" if PALETTE.exists() else "own 32"}
        (V2 / "qa.json").write_text(json.dumps(qa, indent=1, sort_keys=True))
        lines = ["# QA report (v2, grid pipeline)", ""]
        for m, q in sorted(qa.items()):
            lines += [f"## {m}", f"- frames from sheets {q['picks']['frames']} (picked by {q['picks']['by']})",
                      f"- areas: {q['areas']}, palette: {q['palette']}",
                      "- flags: " + ("none" if not q["flags"] else ""), *[f"  - {x}" for x in q["flags"]], ""]
        QA.write_text("\n".join(lines))
    print(f"{move}: row {ROWS / (move + '.png')}, gif {PREV / (move + '.gif')}, "
          + (f"{len(set(flags))} flag(s)" if flags else "no flags"))


def cmd_status(args) -> None:
    picks = load_picks()
    for s in ("originals", "tier1", "tier2"):
        print(f"[{s}]")
        for m in moves_in(s):
            ks = cands(m) if (CAND / m).exists() else []
            p = picks.get(m)
            built = (ROWS / f"{m}.png").exists()
            print(f"  {m:18s} {len(ks)} sheets  pick: {str(p['frames']) if p else '-':<20}  {'built' if built else ''}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("gen"); p.add_argument("move"); p.add_argument("--n", type=int, default=4)
    p = sub.add_parser("all"); p.add_argument("set", choices=["originals", "tier1", "tier2"])
    p.add_argument("--n", type=int, default=4); p.add_argument("--n-hard", type=int, default=8)
    p = sub.add_parser("sheet"); p.add_argument("move")
    p = sub.add_parser("pick"); p.add_argument("move"); p.add_argument("choice"); p.add_argument("--by", default="you")
    p = sub.add_parser("build"); p.add_argument("move")
    p = sub.add_parser("palette"); p.add_argument("--colors", type=int, default=40)
    sub.add_parser("status")
    a = ap.parse_args()
    {"gen": cmd_gen, "all": cmd_all, "sheet": cmd_sheet, "pick": cmd_pick, "build": cmd_build,
     "palette": cmd_palette, "status": cmd_status}[a.cmd](a)


if __name__ == "__main__":
    main()

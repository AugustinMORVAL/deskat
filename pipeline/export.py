"""Export the finished sprites into deskat/assets/ for reuse in other projects.

  assets/characters/iris/
    animations/<move>.png     one row of 6 frames, 181x181 cells, transparent
    previews/<move>.gif       2x preview on a dark background
    iris_atlas.png            every animation stacked, one row each (order = manifest)
    manifest.json             frame size, fps, loop, row index in the atlas, anchor
  assets/objects/<name>.png   props (strip of frames, or _back/_front layers for the box)
  assets/effects/<name>.png   game effects (heart, exclaim, dust)
  each folder: manifest.json

Run: .venv/bin/python export.py
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path

from PIL import Image

import augment as A
import grid as G

ROOT = A.HERE.parent / "assets"
IRIS = ROOT / "characters" / "iris"
OBJECTS, EFFECTS = ROOT / "objects", ROOT / "effects"
EFFECT_NAMES = {"heart", "exclaim", "dust"}


def export_character() -> list[str]:
    patch = json.loads(G.PATCH.read_text())
    order = [m for m in G.ORIGINALS + G.moves_in("tier1") + G.moves_in("tier2") if m in patch]
    (IRIS / "animations").mkdir(parents=True, exist_ok=True)
    (IRIS / "previews").mkdir(parents=True, exist_ok=True)
    atlas = Image.new("RGBA", (G.CELL * 6, G.CELL * len(order)), (0, 0, 0, 0))
    anims = {}
    for r, m in enumerate(order):
        shutil.copy2(G.ROWS / f"{m}.png", IRIS / "animations" / f"{m}.png")
        if (G.PREV / f"{m}.gif").exists():
            shutil.copy2(G.PREV / f"{m}.gif", IRIS / "previews" / f"{m}.gif")
        atlas.alpha_composite(Image.open(G.ROWS / f"{m}.png").convert("RGBA"), (0, r * G.CELL))
        plan = G.plan_of(m)
        anims[m] = {"file": f"animations/{m}.png", "atlasRow": r, "frames": 6, "fps": patch[m]["fps"],
                    "loop": patch[m]["loop"], "anchor": plan.get("anchor", "feet"),
                    "set": plan["set"], "props": plan.get("props", [])}
    atlas.save(IRIS / "iris_atlas.png")
    if G.PALETTE.exists():
        shutil.copy2(G.PALETTE, IRIS / "palette.json")
    (IRIS / "manifest.json").write_text(json.dumps({
        "character": "iris", "description": "pixel-art calico tabby cat, faces right (mirror for left)",
        "frameWidth": G.CELL, "frameHeight": G.CELL, "atlas": "iris_atlas.png",
        "baselineY": G.BASELINE, "centerX": G.CENTER_X,
        "alignment": "feet anims: paws on baselineY; every frame: body centre of mass on centerX; hang/scruff_dangle: top-anchored; climb: centred; peek: bottom edge of the cell",
        "atlasLayout": "one animation per row, 6 frames per row, left to right",
        "animations": anims}, indent=1))
    return order


def export_props() -> tuple[list[str], list[str]]:
    objs, effs = {}, {}
    for name, plan in A.PROPS.items():
        files = sorted(A.PROPS_OUT.glob(f"{name}.png")) + sorted(A.PROPS_OUT.glob(f"{name}_*.png"))
        if not files:
            continue
        dest, man = (EFFECTS, effs) if name in EFFECT_NAMES else (OBJECTS, objs)
        dest.mkdir(parents=True, exist_ok=True)
        for f in files:
            shutil.copy2(f, dest / f.name)
        n = len(plan["frames"])
        im = Image.open(files[0])
        entry = {"description": plan["desc"], "frames": n, "states": plan["frames"]}
        if plan.get("layers"):
            entry.update(layers={"back": f"{name}_back.png", "front": f"{name}_front.png"},
                         note="draw back, then the cat, then front")
            entry.update(width=im.width, height=im.height)
        else:
            entry.update(file=f"{name}.png", frameWidth=im.width // n, frameHeight=im.height,
                         layout="horizontal strip, frames bottom-centred")
        man[name] = entry
    for dest, man in ((OBJECTS, objs), (EFFECTS, effs)):
        if man:
            (dest / "manifest.json").write_text(json.dumps({"scale": "same pixel scale as characters/iris",
                                                            "items": man}, indent=1))
    return sorted(objs), sorted(effs)


if __name__ == "__main__":
    order = export_character()
    objs, effs = export_props()
    print(f"iris: {len(order)} animations -> {IRIS}")
    print(f"objects: {objs}\neffects: {effs}")

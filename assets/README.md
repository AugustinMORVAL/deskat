# deskat assets

Generated pixel-art sprites, engine-agnostic. Each folder has a `manifest.json`.

- `characters/iris/` — the calico tabby cat. 28 animations, 6 frames each, 181×181 px cells, transparent PNG.
  - `animations/<name>.png` one row per animation; `iris_atlas.png` all rows stacked (row index = `atlasRow`).
  - `previews/<name>.gif` 2× previews; `palette.json` the 48 colours every frame uses.
  - The cat faces right: mirror horizontally to walk left.
  - Alignment: grounded animations put the paws on `baselineY`, every frame centres the body on `centerX`,
    so switching animation keeps the cat in place.
- `objects/` — props at the same pixel scale (yarn rotates over 3 frames, bowl full → empty, box in two layers:
  draw `box_back`, then the cat (`sit_in_box`), then `box_front`).
- `effects/` — heart, exclaim, dust puff.

Source and regeneration: `pipeline/` (see `pipeline/README.md`; `export.py` writes this folder).

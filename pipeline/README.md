# deskat sprite pipeline

Generates the iris cat animations and props with ComfyUI (Qwen image edit, `../comfyui`, http://127.0.0.1:8188)
and exports the finished sprites to `../assets/`.

```
grid.py        cat animations: one 3x2 grid per move -> pick -> build
augment.py     props (prop-gen / prop-sheet / prop-pick / prop-build) + shared helpers
export.py      copies the built sprites + manifests into ../assets/
config/        moves.json (poses per move), props.json, workflow_api.json (ComfyUI graph)
reference/     iris.png (original sheet), original_frames/ (its frames + palette), style_cat.png
work/cat/      candidates/<move>/ (every generated grid), contact_sheets/, rows/, previews/,
               picks.json, palette.json, QA.md
work/props/    candidates/<prop>/, contact_sheets/, built/, picks.json, QA.md
```

Change a cat pick: `.venv/bin/python grid.py sheet <move>`, look at `work/cat/contact_sheets/<move>.png`,
then `grid.py pick <move> 3` (or per frame: `3,3,9.2,3,3m,3`; `k.f` = frame f of grid k, `m` = mirrored),
`grid.py build <move>`, `export.py`.
New candidates: `grid.py gen <move> --n 4` (ComfyUI must be running).
Props: same flow with `augment.py prop-sheet|prop-pick|prop-build <name>`.

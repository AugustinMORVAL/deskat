Rules of thumb
- Consistency comes first. 6 even frames beat 12 uneven ones. Every move should come from one sheet drawn together, in the same style and proportions, so the end and start poses line up.
- Extra frames only for continuous cycles. Walk and run are on screen most of the time, so 8 frames each, the classic count for a walk cycle, is worth it. Everything else stays at 6 or fewer; a pose held a bit longer often reads better than more frames.
- Every move must connect to a shared base pose (stand, sit or lie). That keeps the transition graph small and free of pops.
- The code fills the gaps: a constant speed matched to the stride, slight bob and breathing, squash on landing, and short pauses only.

Recommended core set (about 12 moves)

┌─────────────────────────────────────────┬────────┬─────────────────────────────────────┐
│                  Move                   │ Frames │               Covers                │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ idle (with blink)                       │ 6      │ standing still                      │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ walk                                    │ 8      │ moving around                       │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ run                                     │ 8      │ cursor chase, zoomies               │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ stand_to_sit (reversed for standing up) │ 6      │ sitting pose                        │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ lie_down_to_sleep, plus a sleep loop    │ 6      │ napping on the Dock                 │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ stretch                                 │ 6      │ waking up                           │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ jump                                    │ 6      │ platforms, pounce                   │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ sit_swat                                │ 6      │ playing, batting the cursor or yarn │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ groom                                   │ 6      │ idle variety                        │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ startle                                 │ 4–6    │ click reaction, falls               │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ scruff_dangle                           │ 4      │ being dragged                       │
├─────────────────────────────────────────┼────────┼─────────────────────────────────────┤
│ purr (sitting, eyes half-closed)        │ 4      │ petting, with hearts                │
└─────────────────────────────────────────┴────────┴─────────────────────────────────────┘

That covers everything your manager's prompt asks for: walk, run, jump, sleep on the taskbar/Dock, stretch, play, chase the cursor, react to clicks. It adds petting and dragging, which make it feel alive. The first 8 rows already exist, consistent, in the original sheet; only about 4 more need drawing in the same style.

Defer until the core feels perfect: knead, loaf, belly_up, tail_chase, stalk, bat_cursor (use sit_swat), head_track, hang, climb, peek, knock_off, sit_in_box, eat, zoomies (use run), annoyed (use startle).

Simplify the world features too: for the base product, keep the Dock and screen bottoms plus window tops. Defer hanging and climbing, peeking, the box, knick-knacks and multi-monitor jumps. They multiply transitions and the chances of a pop.

This cuts the scope set in PLAN.md (28 animations, M4 world features), so the call is yours. If you agree, I'll add it to docs/FLUIDITY.md as the "base product" plan.

# Sound slots

The files here are **silent placeholders** (0.3 s, 16-bit mono 22050 Hz). Replace each one with a
real sound under the same name. Sound is off by default (Settings > Sound) and is muted
automatically during meetings and full-screen apps.

| File        | Plays when                              | Loop | Suggested length | Notes                                                   |
|-------------|-----------------------------------------|------|------------------|---------------------------------------------------------|
| `purr.wav`  | petting, purring                         | yes  | 2 to 4 s         | Must loop seamlessly (no click at the seam). Keep it soft. |
| `meow.wav`  | greeting, hungry, attention              | no   | 0.4 to 1 s       | Short, friendly.                                        |
| `chirp.wav` | single click, spotting something to hunt | no   | 0.15 to 0.4 s    | Tiny trill.                                             |
| `hiss.wav`  | annoyed (spam clicks)                    | no   | 0.5 to 1 s       | Not too harsh.                                          |

Format: WAV (PCM 16-bit, mono, 22050 or 44100 Hz). Anything WebKit's `decodeAudioData` reads
works (WAV, MP3, AAC), but the file name and `.wav` extension must stay as listed.
Normalize to about -6 dBFS peak; the Settings volume slider scales from there.
A missing or unreadable file is skipped silently.

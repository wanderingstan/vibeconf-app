# Geometric

No face at all: one plain circle or square per state, in the Open Meetings
logo's colours, for calls where a cartoon face feels out of place (#1041).
**Drawn by code**, not generated or vendored: `scripts/emoji-sets/make-geometric.mjs`
writes every file here from SVG, so there is no upstream licence to carry.
Pairs with the `black` background preset.

**Curated set (23 PNGs)**: only the emojis the app shows on its own (modes,
activity, impairment, the idle-mood fidgets). Emojis an agent picks when it
speaks fall back to the native glyph, like any gap in a set.

The design rules, so new glyphs stay consistent:

- One shape per state: a circle or a square, nothing else.
- Colour says what is happening: teal = listening to the room, violet = the
  agent's own mind, orange = its voice, rose = something is wrong, grey = gone.
- Shape says talking vs doing: circles for conversation, squares for acting.
  Squares wherever the avatar rotates hard (working, settling).
- Filled = active, outline = holding back, dotted = absent.
- The mood fidgets (😉 😏 ☺️ 😊 😛 🙃 😌 🥱) are copies of the resting shape, so
  a fidget changes nothing instead of flashing a native face.

Files are 256x256 pngquant'd PNGs named by canonical hex codepoint (FE0F
dropped, ZWJ sequences hyphen-joined), the same scheme as fluent3d. To change a
glyph, edit the script and re-run it; don't edit the PNGs by hand.

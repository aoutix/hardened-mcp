# Logo

Vector rebuild of the hardened-mcp mark: a shield on a dark tile, with a green band across
the middle.

Traced from a 32×32 source, so the geometry below is measured rather than guessed — sub-pixel
edge positions were recovered from the source's own antialiasing. Rendered back down to 32×32,
the SVG differs from the original by a mean of 0.7% per channel, with no pixel off by more
than 40/255.

## Files

| File | Use |
| --- | --- |
| `logo.svg` | The mark. Scalable, so this is the one to use wherever a vector will do. |
| `logo-rounded.svg` | Same, with the apex, shoulders and bottom tip filleted. Reads better above ~256px. |
| `mark.svg` | Shield alone, no tile, transparent. The shield is near-white, so it needs a dark background. |
| `png/logo-{16…2048}.png` | Raster ladder from `logo.svg`, transparent outside the tile's rounded corners. |
| `png/logo-rounded-{512,1024,2048}.png` | Raster from `logo-rounded.svg`. |
| `png/mark-{512,1024,2048}.png` | Raster from `mark.svg`. |

The two corner treatments are indistinguishable at the source's own resolution — the difference
is below what 32×32 could record, so which one is "correct" is a choice rather than a fact.
Sharp is the literal trace; rounded is the softer reading.

## Colours

| | Hex | RGB |
| --- | --- | --- |
| Tile | `#2A2623` | 42, 38, 35 |
| Shield | `#EAE5E3` | 234, 229, 227 |
| Band | `#397B4A` | 57, 123, 74 |

## Geometry

All in the SVG's 32-unit grid.

- Tile: 32 × 32, corner radius 1.24.
- Shield: centred on x = 16, from y = 2.34 (apex) to y = 29.69 (tip), half-width 12.60 — so it
  spans x = 3.40 to 28.60. Straight bevels from the apex down to the shoulders at y = 6.93,
  straight sides to y = 16.42, then a curve to the tip.
- Band: y = 13.58 to 18.42, height 4.85, centred on the tile at y = 16. Clipped to the shield
  rather than drawn as its own shape, so it follows the silhouette on both edges.

## Regenerating

The PNGs are rendered from the SVGs; nothing in the build depends on them. Any renderer will
do — these were produced with headless Chrome at `--force-device-scale-factor=1` and the SVG
sized explicitly in CSS, which avoids the default 300×150 replaced-element size silently
rescaling the artwork.

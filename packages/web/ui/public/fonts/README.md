# Fonts

Self-hosted because the console serves itself under a strict CSP:
`default-src 'none'` with `font-src 'self'`. A webfont from a CDN would be
blocked, and relaxing the CSP to load one would be a poor trade for a typeface.

Both are the **latin subset** of the variable face — the whole weight axis in
one file, 200–800 for Manrope and 100–800 for JetBrains Mono, which is why there
is no second file per weight. Latin only, because the console's own strings are
the only text it renders; it never displays a tool's description in another
script. If that changes, add the subset rather than widening this one.

| File | Family | Axes | Licence |
| --- | --- | --- | --- |
| `manrope-latin.woff2` | Manrope (console text) | `wght 200..800` | SIL Open Font License 1.1 |
| `jetbrainsmono-latin.woff2` | JetBrains Mono | `wght 100..800` | SIL Open Font License 1.1 |

Both licences permit redistribution and bundling, on condition that the
copyright notice and the licence go with the fonts. Both are in `OFL.txt`,
next to the fonts, and that file ships in the package. Retrieved from the Google
Fonts CSS2 API, which serves the upstream faces.

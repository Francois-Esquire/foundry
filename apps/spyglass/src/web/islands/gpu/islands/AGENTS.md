# Islands rendering

Spyglass [syncs this copy](../../README.md) with the Islands prototype.
Keep edits focused and skip formatting and linting here. The prototype
holds the capture tools, fixtures and tests.

## What belongs in a frame

Follow the [map pipeline](README.md#the-frame). Bake static fields only
when their inputs change. Keep chart searches, tile stitching and
[selection resolves](README.md#selection) out of the frame loop. Sample
continuous fields with hardware filtering and load IDs and masks exactly.
See [world layers](WORLD.md) and [town layout](TOWNS.md) for how files
and folders become scenery.

- Decide capacity in [capacityOf](maps/bake-layout.ts). Keep mirrored WGSL
  limits aligned. Fail clearly if a chart exceeds device limits.
- Preserve fitted bounds, power-of-two map sides, texel density and the 2D
  texture interface. Measure both chart sizes before merging shader variants.
- When adding [sea parameters](sea/sea-params.ts), update the
  [controls](sea/sea-settings.ts), bake dependencies and colour keys as applicable.
- Read `frame.done` after the callback returns. Submission replaces the
  already resolved placeholder.

## Verifying changes

Validate changed WGSL on a real device with the installed vgpu CLI.
Compare [captures](README.md#shots-and-timings) pixel by pixel. GPU atomics
can cause a one-level difference in `close.png` and `fitted.png`.

Measure frame rate in the browser with the same GPU, chart, camera,
settings, canvas and pixel ratio. Keep the clipmap and workload fixed.
Record geometry and pass counts, bake time and resident memory separately.
Check [scaling](README.md#scaling-verification), including high-index picks,
overlapping highlights and world expansion.

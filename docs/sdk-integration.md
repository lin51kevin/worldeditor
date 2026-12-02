# rnk-next SDK Integration Guide

worldeditor-next can be built as a self-contained **SDK bundle** so an external
host application (the Cybertron WebPages app, via its `rnk-next` abstraction
layer) can embed it as a road-network rendering engine.

This document covers how to build the bundle, what it contains, and how the host
app consumes it.

## What the SDK is

The SDK exposes worldeditor-next's existing pieces through a fixed contract the
host registers at runtime:

- a **WebGPU renderer** factory (`ViewportRenderer`, wrapped to the host contract),
- a **WASM compute** surface (`we_wasm` bindings for parsing/geometry/picking),
- a **GeoZ importer** (`importGeoZ`).

Source of truth:

- Adapter: `frontend/src/integration/rnkNextSdk.ts`
- Build config: `frontend/vite.rnk-next.config.ts`

## Building the bundle

```bash
just build-rnk
```

This first builds the **slim** WASM package (`opendrive + render + pointcloud +
picking` only, no `extra-modules`) into `frontend/wasm/pkg-slim/`, then runs
`vite build --config vite.rnk-next.config.ts`. The vite config aliases the
shared `wasm/pkg/we_wasm` imports to `wasm/pkg-slim/we_wasm`, so the SDK bundle
embeds the slim build while the desktop editor keeps using the FULL build in
`frontend/wasm/pkg/`. The result is a single self-contained ESM file plus copied
static assets:

```
frontend/dist-rnk/
  we-next-sdk.js               # the SDK bundle (entry: createWorldEditorSdk)
  we-next-sdk.wasm             # the slim wasm-bindgen binary (copied from pkg-slim)
  assets/textures/**           # copied from frontend/public/ (signs, lights, paints)
  config/intents.json          # copied from frontend/public/
  favicon*.png, favicon.ico    # copied from frontend/public/
```

> `frontend/dist-rnk/` and `frontend/wasm/pkg-slim/` are **generated output** and
> are git-ignored. Do not commit them. The textures and config under dist-rnk
> are copies of `frontend/public/**`; that public folder is the source of truth.
> Rebuild with `just build-rnk` whenever the SDK source or public assets change.
> (`yarn build:rnk` alone only runs the vite step and assumes `pkg-slim` already
> exists.)

The WASM binary is emitted as `we-next-sdk.wasm` (the vite build copies
`pkg-slim/we_wasm_bg.wasm` under the unified vendor name) and is intentionally
**not** inlined. The host serves it as a separate asset and points the SDK at
its location (see below).

## Consuming the SDK from the host app

Once the bundle is vendored into the host project, register it with `rnk-next`:

```ts
import { createWorldEditorSdk } from 'worldeditor-next/rnkNextSdk';
import { registerWorldEditorSdk } from 'utils/rnk-next';

// `wasmInput` tells the SDK where to find the WASM binary. When vendored, the
// package-relative default path is no longer valid, so pass an explicit URL,
// a pre-fetched Request, or raw bytes/module.
registerWorldEditorSdk(
  await createWorldEditorSdk({
    wasmInput: new URL('/assets/we-next-sdk.wasm', window.location.origin),
  }),
);
```

`createWorldEditorSdk()` fully initializes (instantiates the WASM module) before
it resolves, so the synchronous WASM wrappers can be called immediately.

### `CreateWorldEditorSdkOptions`

| Option      | Type                                                                       | Notes                                                              |
| ----------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `wasmInput` | `string \| URL \| Request \| ArrayBuffer \| Uint8Array \| WebAssembly.Module` | Location of the emitted `we-next-sdk.wasm`. Defaults to the package-relative path. |

## Public surface

`createWorldEditorSdk()` returns a `WorldEditorSdk`:

```ts
interface WorldEditorSdk {
  createRenderer(): WorldEditorRenderer; // WebGPU renderer (2D/3D)
  wasm: WorldEditorWasm;                 // parse + geometry + picking
  geoz: WorldEditorGeoZ;                 // GeoZ importer
}
```

- **`createRenderer()`** — `init(canvas)`, `render()`, `resize()`, `setDimension('2d' | '3d')`,
  `set2DView()`, vertex uploads (`uploadRoadVertices`, `uploadLaneLineVertices`,
  `uploadHighlightVertices`, `uploadSpriteData`, `uploadPaintData`,
  `uploadOverlayVertices`), grid/axis/background config, `unprojectToGround()`,
  `fitToVertices()`, `toDataURL()`, and a texture manager (`getTextureManager()`,
  `waitForManifest()`).
- **`wasm`** — `parse_opendrive()`, road/lane/junction/object/center-line/paint
  vertex generators, `set_project_cache()` + `pick_lane_at_point_cached()`,
  `generate_lane_highlight_vertices()`, `get_project_bounds()`, and
  `generate_sprite_data()` for textured billboards.
- **`geoz`** — `importGeoZ(buffer, fileName?)`.

### Large 3DGS scenes (SOG)

A multi-GB PLY cannot be read with `file.arrayBuffer()` in a browser. The
renderer instead loads the compressed [SOG](https://github.com/playcanvas/splat-transform)
format (about 8x smaller, no splat is dropped), decoding WebP images in WASM:

- `loadGaussianSplatsSog(metaUrl, options?)` — unbundled `meta.json` + WebP images.
- `loadGaussianSplatsStreamed(lodMetaUrl, options?)` — `lod-meta.json` chunk set,
  decoded chunk by chunk and uploaded to the GPU incrementally, so the whole
  cloud is never resident in JS memory. Scenes above 16M splats use the GPU sort.

Both accept `GaussianSplatSogOptions` (`worldAligned`, `origin`, `signal`, `decodeWorkers`,
and for streamed `lod` / `onProgress`) and resolve with `GaussianSplatInfo`. Feature-detect
them (they are optional on `WorldEditorRenderer`). SOG v3 only; SH bands above 3 are dropped.

Download, WebP decode and GPU repacking run in a pool of Web Workers (up to 6, one
WASM instance each) so the page stays responsive while a large scene loads. Workers
need the `wasmInput` location passed to `createWorldEditorSdk` (relative URLs are
resolved against the page) and a CSP that allows `blob:` workers; otherwise loading
falls back to the main thread. `decodeWorkers: 0` forces the main thread.

PLY to SOG conversion and fidelity verification live in `tools/ply-to-sog/`
(`ply-to-sog.mjs --format streamed --verify-only --render-check`).

The GPU depth sort culls splats outside the view frustum (pixel-identical to
no culling) and sorts only the survivors, so frame time follows what the camera
sees rather than the cloud size. `setSplatFrustumCull(false)` (optional) turns the
culling off for diagnosis.

### Frame timings overlay

`setPerfOverlay(enabled, options?)` (optional) shows or hides an overlay at the bottom left of
the canvas. It is off by default, drawn as a fixed-position DOM element placed from the
canvas's bounding box (so it works wherever the host puts the canvas), and ignores pointer
input. `options.locale` is the host's language (`zh*` for Chinese, anything else for English;
the browser's language when omitted), so the texts follow the host's interface. A reference for
every metric, in Chinese, is in [perf-overlay.md](perf-overlay.md).

The overlay shows measurements and draws no conclusion from them about what is slow, and it
carries no text that explains them: how to read the rows is written below. Readings that have a
reference come with a verdict, coloured green, yellow or red. The numbers are taken over the
latest second (about 60 drawn frames) and averaged.

| Row | Reading | Verdict |
| --- | --- | --- |
| **FPS** | Frames per second actually drawn, and the lowest the graph dips to (`最低` / `low`) | 55 or more: full (`满帧`); 30 to 55: dropping (`掉帧`); below 30: stuttering (`卡顿`) |
| **GPU** | How much of the time the GPU is busy (at most 100%, as a system monitor reads its utilization), and the GPU time of a drawn frame in ms | below 50%: normal (`正常`); 50% up to 85%: high (`偏高`); 85% or more: full (`满载`) |
| **Sort** (`排序`) | Time of one GPU depth sort of the splats, in ms | none; the row only exists for a scene with splats whose sort is timed |
| **Splats** (`点数`) | Splats the last frame drew (after culling and thinning) and splats loaded so far; a scene that is still streaming in shows `loaded / total` | none, just counts; the row only exists for a scene with Gaussian splats |
| **VRAM** (`显存`) | Estimate of the GPU memory the renderer holds, with buffers and textures apart | none: the browser gives no total to judge it by |
| **Stalls** (`主线程`) | Frames that took over 50 ms to produce in the last 10 s: how many, the worst one and the script it ran | none: green; any: yellow; red when the worst took 200 ms or more; the row is left out where the browser cannot tell |

The graph shows the frame rate of each of the last 180 drawn frames (oldest left, one bar per
frame, higher is better). A bar is the frame rate averaged over its frame and the three before
it (four frames divided by the time they took), because frames often reach the GPU in uneven
bursts, two close together and then a wait, and read one by one they would alternate fast and
slow while the pace is steady; a single stall shows as a dip four bars wide. 60 fps is the top
of the graph and a line marks 30. The bars are coloured like the FPS verdict (green full,
yellow dropping, red stuttering), so a dip stands out; a rate above 60 is cut off at the top.
It needs no GPU timing, so it is drawn on devices without it too.

- **FPS** averages the time between the starts of consecutive drawn frames, so one long stall
  pulls it down. The lowest is the lowest bar of the graph (any four frames in a row) among the
  latest second, not a single frame's blip. It sees stalls anywhere in the frame loop, including
  host work and uploads the GPU row cannot. A gap over a second counts as the scene
  sitting idle and is left out. It cannot exceed the display's refresh rate. The reference is
  fixed at 60: on a faster display a frame rate above 60 still counts as full.
- **Reading the rows.** The overlay does not say what holds the frame rate back; this is how
  to work it out. When the frame rate is low and the GPU is full (red), the GPU is the cause.
  When the GPU is not full, the cause is not the GPU: the renderer's own JavaScript (it has no
  row of its own), page scripts other than the renderer's (one that takes 25 ms of every frame
  shows in no row but the frame rate, since Stalls only counts frames over 50 ms), another
  program using the GPU (the page's own GPU time stays small, its frames just arrive late),
  the display, or a host that does not draw continuously. A one-line verdict was tried and
  taken out: against ten loads of a known cause (one run each, one machine) it was right in
  six, reasonable in one, half right in one (two causes at once, only one named) and blind or
  wrong in two (that page script, which it did not see, and the other program, which it called
  a stalled main thread). The 50% and 85% marks of the GPU row are rules of thumb, not
  calibrated on a scene: loops that kept the GPU saturated read 86% to 91%, so 85% is where it
  is full.
- **GPU** is how much of the time the GPU is busy: the average GPU time of a drawn frame times
  the frames drawn per second (the FPS row's rate), at most 100%. A GPU that needs 20 ms of each
  frame at 40 fps is busy 80% of the time; at 60 fps this is the share of a 16.7 ms frame. It is
  rated on the whole percent it shows, so a number is never in a state that it does not say. It
  is not Windows' own counter (a page cannot read that) but an estimate from the GPU's
  timestamps, and it covers this page only: the desktop and other programs count in Task
  Manager's figure and not here. Against the Windows GPU Engine counter of the Chrome process
  (an RTX 3070, one run each) loops that kept the GPU saturated read 91% and 86% against 91.3%
  and 89.5%, one that kept it busy about a third of the time 36% against 37%, one about 60% of
  the time 60% against 62%, and a light one 22% against 31.7% (the system also counts the
  browser's own compositing there).
  The GPU time of a frame is the span it occupies on the GPU, measured with timestamp queries
  (an empty marker pass at the start, the last render pass stamps the end). It includes the GPU
  depth sort and any idle gap between passes, so those count as busy, and nothing the browser
  does outside them (uploads, compositing). It needs the `timestamp-query` device feature,
  otherwise the overlay says so. Results come back a frame or so late, and a frame is left
  untimed while every readback slot is busy. The GPU clock moves the very same work between
  levels (about 2x on the card this was measured on), so a lightly loaded GPU can read higher
  than its capability.
- **Sort** is the smoothed GPU time of one splat depth sort, which the engine already measures
  to pace its sorting, so it costs nothing extra. It is a time per sort, not per frame (a sort
  runs at most once a frame, less often under the engine's rate cap, and not while the camera is
  still), so it has no percentage and no verdict: it is not a share of anything. A sort runs in
  the frame's own commands, so it is part of the GPU time above and not on top of it. The row
  only exists for the GPU sort on a device with timestamp queries.
- **Splats** counts the static scene only, not actor splats. *Drawn* is what the last frame's
  GPU sort kept (the indirect draw's instance count, after frustum culling and, while the
  camera moves, the interactive budget's thinning), read back from the GPU about four times a
  second; the overlay asks again only once the last answer is back, and a failed or empty
  answer leaves the last count on show. A cloud drawn by the CPU sort reports its visible
  prefix instead. *Loaded* is what has been uploaded so far: it grows while a streamed scene
  arrives (against the total it will reach), and for a LOD stream it is the resident splats,
  not the store's capacity.
- **VRAM** is not measured: WebGPU has no call for memory use (nor for how much a device has;
  that is only given with Chrome's developer flag). The renderer counts the size of every buffer
  and texture it creates on the device, from the moment it takes the device, and takes it off
  when it is destroyed or collected. So it misses nothing the renderer made, but drivers add
  padding and alignment, and the swap chain is not made through the device. A texture is sized
  from its format, mips, layers and samples; a format it does not know counts as 4 bytes a
  pixel. It is kept for real `GPUDevice`s only. As a scale: 300 000 splats of SH degree 0 added
  16 MB (about 56 bytes each, the sort's buffers included; the packed layout alone is 48 bytes
  at degree 0 and 140 at degree 3), and one buffer cannot pass the device's limit (2 GiB on the
  card this was measured on).
- **Stalls** uses the browser's Long Animation Frames API (Chromium; elsewhere the row is left
  out): frames that took over 50 ms to produce. The row counts those that ended in the last ten
  seconds and gives the worst, with the function and file of the script that took most of it.
  A script that blocks the page for a while shows up here, named. A frame that ran no script
  (`非脚本`) is not necessarily the main thread: the GPU or the compositor making the page wait
  gives frames like that too (200 ms ones while another program used the GPU, 80 ms ones in a
  loop that was simply GPU-bound), so read it as "the main thread, or the GPU or compositor
  making it wait". Frames under 50 ms never show.
- Large splat scenes keep the static layer in a cache and redraw it only when the camera, the
  scene or its sort order changed. A frame that reused the cache is much cheaper than a
  redraw, so the overlay adds `redraw N%  cached N%` once any frame in the latest second
  reused the cache. The GPU average follows the mix: while the camera moves, every frame is a
  redraw.
- Only frames that are really drawn are sampled (snapshot captures are left out). A host
  that renders on demand sees the overlay advance while the scene changes, and its numbers
  stay at the last busy stretch while it is idle; switching it on draws one frame so it has a
  first sample. An engine-owned render loop keeps drawing while the overlay is on.
- A switch turned on before `init()` takes effect once the renderer has a device, and
  survives a device loss.

See `frontend/src/integration/rnkNextSdk.ts` for the authoritative type
definitions and JSDoc.

## Serving the WASM and texture assets

The host must serve, alongside the bundle:

1. `we-next-sdk.wasm` — referenced via `wasmInput`.
2. The contents of `dist-rnk/assets/textures/**` and `dist-rnk/config/intents.json`
   — the renderer's texture manager fetches the manifest and texture PNGs at the
   `basePath` declared in `assets/textures/manifest.json` (default `/assets/textures`).

If the host serves these from a different base path, ensure the manifest's
`basePath` and the served URLs line up.

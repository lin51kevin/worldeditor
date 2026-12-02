/**
 * rnk-next integration adapter.
 *
 * The Cybertron WebPages app embeds worldeditor-next as its road-network
 * rendering engine through a small abstraction layer it calls `rnk-next`. That
 * layer expects a runtime-injected SDK object of a fixed shape (a renderer
 * factory, a WASM compute surface, and a GeoZ importer) and registers it via
 * its own `registerWorldEditorSdk(sdk)`.
 *
 * This module builds exactly that SDK object out of worldeditor-next's existing
 * pieces:
 *   - {@link ViewportRenderer} (WebGPU) — wrapped to the renderer contract,
 *   - the `we_wasm` bindings — wrapped to the compute contract,
 *   - the GeoZ {@link importGeoZ} parser.
 *
 * Usage from the host app (WebPages), once this bundle is vendored:
 *   import { createWorldEditorSdk } from 'worldeditor-next/rnkNextSdk';
 *   import { registerWorldEditorSdk } from 'utils/rnk-next';
 *   registerWorldEditorSdk(await createWorldEditorSdk());
 *
 * The SDK is fully initialized before it is returned (WASM module instantiated),
 * so the host may call the synchronous WASM wrappers immediately.
 */
import { importGeoZ } from '../plugins/io/geoz/parser';
import { ViewportRenderer } from '../viewport/renderer';
import { createMinLineWidthSync } from '../viewport/minLineWidthSync';
import type { SpriteInstance, PaintInstance } from '../viewport/spriteRenderer';
import type {
  SplatRenderMode,
  SplatSampleMode,
  SplatUploadStatus,
} from '../viewport/gaussian/splatRenderer';
import { assertGaussianSplatLayout } from '../viewport/gaussian/splatLayout';
import type { SogWasm, StreamedProgress } from './sogLoader';
import type { LodStreamHandle, LodStreamingOptions } from './lodStreamer';
import {
  loadLodStreamedIntoRenderer,
  loadSogIntoRenderer,
  loadStreamedSogIntoRenderer,
  supportsLodStreaming,
} from './sogRendererBridge';
import { resolveWasmSource, type SogWasmSource } from './sogDecodePool';
import { openSogDecoderFor } from './sogDecoderSession';
import { loadSogWorkerFactory } from './sogWorkerFactory';
import { parseGlbMesh, isGlb } from '../viewport/glbMesh';
import { CaseActorLayer, parsePlyFirstVertex, type ActorBoxStyle, type CaseActorBox } from '../plugins/npc-actors';

type WasmModule = typeof import('../../wasm/pkg/we_wasm');

/** Opaque project model produced by parsing OpenDRIVE / GeoZ. */
export type WorldEditorProject = unknown;

/** Lane pick identity returned by the cached picker. */
export interface LanePick {
  roadId: string;
  sectionIndex: number;
  laneId: number;
}

/** Planar bounding box. */
export interface ProjectBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/** Texture resolver surface exposed to the host for sprite billboards. */
export interface WorldEditorTextureManager {
  resolveSignalTexture(signalType: string, signalSubtype: string, value?: string): string | null;
}

/** Sprite metadata emitted by `generate_sprite_data` (traffic lights / signs). */
export interface SpriteMeta {
  pos: [number, number, number];
  signal_type: string;
  subtype: string;
  w: number;
  h: number;
  value: string;
}

/** Paint metadata emitted by `generate_sprite_data` (road-surface painted quads). */
export interface PaintMeta {
  pos: [number, number, number];
  subtype: string;
  w: number;
  h: number;
  rot: number;
}

/** Sprite/paint bundle from `generate_sprite_data`. */
export interface SpriteDataResult {
  sprites: SpriteMeta[];
  paints: PaintMeta[];
}

/**
 * Summary of a loaded point cloud (logsim road mesh).
 *
 * `origin` is the shift the WASM parser applied to keep the cloud near zero
 * (absolute first-vertex − rendered first-vertex). Callers render trajectories
 * in the same origin-relative frame so both align. `min`/`max` are the cloud's
 * (origin-relative) planar bounds, suitable for camera framing.
 */
export interface PointCloudInfo {
  count: number;
  min: [number, number, number];
  max: [number, number, number];
  origin: [number, number, number];
}

/**
 * Summary of a loaded 3D Gaussian Splatting cloud. Mirrors {@link PointCloudInfo}
 * (origin-relative bounds + render origin) plus the cloud's SH degree.
 */
export interface GaussianSplatInfo {
  count: number;
  min: [number, number, number];
  max: [number, number, number];
  origin: [number, number, number];
  shDegree: number;
  layoutVersion: number;
  uploadStatus: SplatUploadStatus;
  /**
   * Present when the scene was loaded with `lodStreaming`: control of the stream
   * that keeps following the camera. The SDK stops it when another scene replaces
   * this one, so calling `dispose` is only needed to stop earlier.
   */
  lodStream?: LodStreamHandle;
}

/** Per-load options for {@link WorldEditorRenderer.loadGaussianSplatsSog} / `loadGaussianSplatsStreamed`. */
export interface GaussianSplatSogOptions {
  /**
   * Keep positions in the file's absolute frame (origin `[0,0,0]`) instead of
   * subtracting a render origin; used when the splats must overlay an
   * OpenDRIVE map. Default: origin-relative, like {@link WorldEditorRenderer.loadGaussianSplats}.
   */
  worldAligned?: boolean;
  /**
   * Explicit render origin subtracted from every position (overrides
   * `worldAligned`); lets several clouds share one frame, e.g. a scene mesh's origin.
   */
  origin?: readonly [number, number, number];
  /** Cancels the download/decode; the pending upload is discarded. */
  signal?: AbortSignal;
  /** Streamed SOG only: LOD level to load (default 0 = full detail). */
  lod?: number;
  /** Called after every decoded chunk (streamed) or uploaded slice (single SOG). */
  onProgress?: (progress: StreamedProgress) => void;
  /**
   * Draw the splats uploaded so far while the load is still running, instead of
   * showing the scene only once every splat is on the GPU. Needs the GPU depth
   * sort (`setSplatGpuSort(true)`); without it the scene still appears at the
   * end. Default `false`. The returned promise still resolves after the last splat.
   */
  progressive?: boolean;
  /**
   * Called once when the scene first becomes visible: after the first uploaded
   * slice when `progressive` is on and supported, otherwise when the load completes.
   */
  onFirstReady?: () => void;
  /**
   * Streamed SOG only: keep just the LOD levels and regions the camera needs on
   * the GPU instead of the whole scene, within a splat budget (`true` = defaults,
   * 8M splats). Needs the GPU depth sort and a `lod-meta.json` with several LOD
   * levels; a single-level scene ignores it and loads whole. The promise resolves once the first view is resident and the returned
   * `lodStream` handle then follows the camera. Default off.
   */
  lodStreaming?: boolean | LodStreamingOptions;
  /**
   * Web Workers that download and decode the scene off the main thread. Default:
   * automatic (up to 6 for a streamed scene, 1 for a single SOG); `0` decodes
   * on the calling thread. Needs the `wasmInput` location given to
   * {@link createWorldEditorSdk}.
   */
  decodeWorkers?: number;
  /**
   * Load only the base colour (SH0) of a scene with more than this many splats,
   * skipping the view-dependent SH download and ~3/4 of its GPU memory, so a huge
   * scene still fits in VRAM. Not applied to LOD streaming. Default: keep every band.
   */
  shMaxSplats?: number;
}

/** Per-load overrides for {@link WorldEditorRenderer.loadPointCloud}. */
export interface PointCloudLoadOptions {
  /** Point-cloud file format (default: inferred from the URL extension). */
  format?: string;
  /** Color mode: `elevation` | `rgb` | `intensity` (default: `elevation`). */
  colorMode?: string;
  /** Max points uploaded after stride decimation (default: 2,000,000). */
  maxPoints?: number;
}

/** Renderer contract consumed by rnk-next. */
export interface WorldEditorRenderer {
  init(canvas: HTMLCanvasElement): Promise<boolean>;
  dispose(): void;
  render(): void;
  markSceneDirty(): void;
  resize(width: number, height: number): Promise<void>;
  /**
   * Render at `ratio` device pixels per CSS pixel (e.g. `devicePixelRatio`).
   * `resize`, pointer coordinates and projection results stay in CSS px. May be
   * called before `init`.
   */
  setPixelRatio?(ratio: number): void;
  setDimension(dimension: '2d' | '3d'): void;
  set2DView(centerX: number, centerY: number, metersPerPixel: number): void;
  uploadRoadVertices(data: Float32Array): void;
  uploadLaneLineVertices(data: Float32Array): void;
  /**
   * Upload native-width lane-mark ribbons from
   * {@link WorldEditorWasm.generate_lane_line_ribbon_vertices}. Widened to a
   * minimum on-screen width in the shader, so zoom changes need no regeneration.
   */
  uploadLaneLineRibbonVertices?(data: Float32Array): void;
  uploadHighlightVertices(data: Float32Array): void;
  clearHighlight(): void;
  unprojectToGround(screenX: number, screenY: number): { x: number; y: number } | null;
  /** Unproject a screen pixel to world XY on the horizontal plane at z = worldZ. */
  unprojectToPlane(screenX: number, screenY: number, worldZ: number): { x: number; y: number } | null;
  /**
   * Project a world point to a PAGE-space pixel (canvas rect offset included),
   * or null when it is behind the camera. Hosts position DOM overlays and
   * hit-test screen-space manipulators against this.
   */
  projectWorldToScreen(worldX: number, worldY: number, worldZ?: number): { x: number; y: number } | null;
  fitToVertices(data: Float32Array): void;
  toDataURL(): string;

  // ── Visual configuration (grid / axis / background) ──────────────────────
  /** Toggle the world grid overlay. */
  setShowGrid(show: boolean): void;
  /** Toggle the X/Y axis indicator overlay. */
  setShowAxis(show: boolean): void;
  /** Set the background clear color. Pass `a = 0` for a transparent canvas. */
  setClearColor(r: number, g: number, b: number, a?: number): void;

  // ── Map feature layers (markings / signs / objects / parking) ────────────
  /** Upload textured billboard sprites (traffic lights / road signs). */
  uploadSpriteData(sprites: SpriteInstance[]): void;
  /** Upload textured road-surface paint quads. */
  uploadPaintData(paints: PaintInstance[]): void;
  /** Upload bridge/tunnel overlay vertices (7 floats per vertex). */
  uploadOverlayVertices(data: Float32Array): void;
  /** Texture resolver (null until the renderer is initialized). */
  getTextureManager(): WorldEditorTextureManager | null;
  /** Resolves once the texture manifest has loaded (or failed gracefully). */
  waitForManifest(): Promise<void>;

  // ── Case-actor plugin (dynamic scenario boxes + trajectories + 3D camera) ──
  /** Replace the dynamic actor bounding boxes (opponents / ego / waypoints / triggers). */
  uploadActorBoxes(boxes: CaseActorBox[]): void;
  /** Remove all actor boxes and trajectory ribbons. */
  clearActorBoxes(): void;
  /** Render non-waypoint actor boxes as wireframe (no fill) to cut overdraw. */
  setActorBoxWireframe(enabled: boolean): void;
  /**
   * Override the actor look (selection colours, edge thickness, handle shape)
   * so the host can match its own design language. Unset fields are kept.
   */
  setActorBoxStyle(style: Partial<ActorBoxStyle>): void;
  /**
   * Wireframe edge bar width in meters. A fixed metric thickness goes sub-pixel
   * when zoomed out and MSAA then draws the wireframe dashed, so hosts that care
   * drive a screen-stable value from the current camera scale.
   */
  setActorBoxEdgeWidth(meters: number): void;
  /** Trajectory ribbon width in meters. */
  setPathWidth(meters: number): void;
  /** Make translucent actor geometry write depth (solid-volume wireframe). */
  setActorDepthWrite(enabled: boolean): void;
  /** Upload trajectory segments (flat pairs: 14 floats per segment: 2 × xyz+rgba). */
  uploadPathLines(segments: Float32Array): void;
  /** Pick the top-most actor box under a page-space point, or null. */
  pickActor(clientX: number, clientY: number): { id: string } | null;
  /** Begin a 3D camera drag (orbit/pan/fly per button+modifiers). */
  cameraBeginDrag(
    button: number,
    event: { clientX: number; clientY: number; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean },
  ): boolean;
  /** Update the active 3D camera drag with the current pointer position. */
  cameraUpdateDrag(event: { clientX: number; clientY: number; buttons: number }): void;
  /** End the active 3D camera drag. */
  cameraEndDrag(): void;
  /** Zoom the 3D camera by a wheel delta. */
  cameraWheel(deltaY: number): void;
  /**
   * Whether `cameraUpdateDrag` / `cameraWheel` draw a frame themselves (default
   * `true`). Hosts that render once per display frame pass `false` and render after
   * the gesture, so a huge splat scene is not drawn twice per frame.
   */
  setCameraInputRendersFrame?(enabled: boolean): void;
  /**
   * Reuse the static layer (roads, static scene, scene splats) between frames while
   * the camera and that content are unchanged, redrawing only actors, paths and
   * gizmos. Big win for huge splat scenes under a still camera. Default off.
   */
  setStaticLayerCache?(enabled: boolean): void;
  /**
   * Translate the camera along its current view basis (WASD/QE roaming).
   * Components are in [-1, 1], `dt` in seconds; speed scales with camera
   * distance. Unlike fly mode this keeps the current orientation.
   */
  roamMove(forward: number, right: number, up: number, dt: number, sprint?: boolean): void;
  /** Orbit pivot in the render frame + world units per pixel at that depth. */
  getOrbitPivot(): [number, number, number, number];
  /** Camera position + world units per pixel per meter of depth. */
  getCameraPose(): [number, number, number, number];
  /** True once the viewport is in 3D and the 2D<->3D transition has finished. */
  is3DCameraReady(): boolean;
  /** Right-button drag behaviour in 3D: Unreal-style fly, or centre orbit. */
  setRightDragAction(action: 'fly' | 'orbit'): void;
  /** Frame the 3D camera to fit a planar bounds (world meters). */
  frameScene3D(minX: number, minY: number, maxX: number, maxY: number): void;
  /** Recenter the 3D camera on a ground point, preserving zoom/orientation. */
  centerCamera3D(x: number, y: number): void;
  /**
   * Position the camera in a racing-game chase view behind a moving entity
   * (`yaw` in radians, 0 = +X, CCW). Used for the "跟车视角" preview mode.
   * The optional offsets let the host pick its own framing (metres); omitted
   * values fall back to the controller's chase-cam defaults.
   */
  setChaseCam3D?(
    x: number,
    y: number,
    z: number,
    yaw: number,
    behindDist?: number,
    height?: number,
    lookAheadDist?: number,
  ): void;
  /**
   * Position the camera in a first-person / front-facing view from an entity
   * (`yaw` in radians). Used for the "前置摄像头视角" preview mode.
   */
  setFrontCam3D?(x: number, y: number, z: number, yaw: number): void;
  /** Disable manual camera navigation while a follow/chase camera owns it. */
  setChaseCameraActive?(active: boolean): void;

  // ── Point cloud (logsim scene mesh) ──────────────────────────────────
  /**
   * Fetch, parse, decimate and upload a point-cloud file (e.g. a logsim
   * `road_mesh.ply`), adopting its render origin as the scene origin so
   * subsequently uploaded actor boxes / trajectory ribbons align with it.
   * Resolves with the cloud's (origin-relative) bounds + origin, or `undefined`
   * when unsupported. The origin can be passed to the trajectory viewer
   * (`playTraj`/`openTrajFile`) to align the self-contained playback path too.
   *
   * A `.glb`/`.gltf` binary glTF scene mesh (e.g. `road_mesh.glb`) is detected
   * automatically and rendered as an opaque, vertex-colored triangle surface
   * (its baked asphalt / lane paint / crosswalk colors) instead of points.
   */
  loadPointCloud(url: string, options?: PointCloudLoadOptions): Promise<PointCloudInfo | undefined>;
  /**
   * Upload an interleaved point-cloud buffer (6 floats/point: x,y,z,r,g,b, as
   * produced by `point_cloud_render_buffer`). The adapter expands it to the
   * renderer's 7-float (rgba) point layout.
   */
  uploadPointCloud(data: Float32Array): void;
  /** Remove the uploaded point cloud. */
  clearPointCloud(): void;
  /**
   * Upload an indexed, vertex-colored ground surface mesh (7 floats/vertex:
   * x,y,z,r,g,b,a + a 32-bit index buffer), e.g. a logsim `road_mesh.glb`,
   * rendered as an opaque triangle surface beneath the roads. Passing empty
   * data clears the current ground mesh.
   */
  uploadGroundMeshIndexed(vertexData: Float32Array, indices: Uint32Array): void;
  /** Remove the uploaded ground surface mesh. */
  clearGroundMesh(): void;
  /**
   * Upload an indexed, vertex-colored ego vehicle mesh (7 floats/vertex:
   * x,y,z,r,g,b,a + a 32-bit index buffer), e.g. a world-transformed ego
   * `.glb`, rendered as an opaque triangle model (shared basic pipeline) so
   * the main vehicle is a solid mesh distinct from the translucent opponent
   * boxes. Passing empty data clears the current ego mesh.
   */
  uploadEgoMeshIndexed(vertexData: Float32Array, indices: Uint32Array): void;
  /** Remove the uploaded ego vehicle mesh. */
  clearEgoMesh(): void;
  /**
   * Upload opponent (NPC) model point clouds into a buffer separate from the
   * road cloud (6 floats/point: x,y,z,r,g,b), so per-frame opponent updates
   * never re-upload the (large) static road mesh. Expanded to 7-float (rgba).
   */
  uploadActorPointCloud(data: Float32Array): void;
  /** Remove the uploaded opponent model point clouds. */
  clearActorPointCloud(): void;
  /**
   * Fetch, parse and upload a 3D Gaussian Splatting `.ply` as true anisotropic
   * splats (view-dependent SH). Resolves with the cloud's (origin-relative)
   * bounds + origin + SH degree, or `undefined` when the running bundle lacks
   * 3DGS support. `full` (default) does not parse-decimate; callers must select
   * `decimated` explicitly to apply the load/quality budgets.
   */
  loadGaussianSplats?(
    url: string,
    sampleMode?: SplatSampleMode,
    quality?: number,
    renderMode?: SplatRenderMode,
  ): Promise<GaussianSplatInfo | undefined>;
  /**
   * Upload an already-parsed 3D Gaussian Splatting SH buffer (as produced by
   * Rust `gaussian_splat_buffer_sh` layout identified by `layoutVersion`.
   * Prefer {@link loadGaussianSplats} for the common fetch-and-render path.
   * `sampleMode` chooses how oversized clouds are reduced to fit the GPU budget
   * (`uniform` = even detail, `importance` = keep the largest/most-opaque
   * splats); `quality` (0..1] caps the kept fraction (fidelity vs memory).
   * Optional so hosts bundling an older SDK degrade gracefully.
   */
  uploadGaussianSplats?(
    data: Uint32Array,
    shDegree: number,
    layoutVersion: number,
    sampleMode?: SplatSampleMode,
    quality?: number,
    renderMode?: SplatRenderMode,
  ): SplatUploadStatus;
  /** Latest structured Gaussian upload/fidelity status. */
  getGaussianSplatUploadStatus?(): Readonly<SplatUploadStatus> | null;
  /**
   * Fetch, decode and upload an unbundled SOG (`meta.json` + WebP images) as
   * full-fidelity splats. SOG is ~8x smaller than the source PLY. Resolves with
   * the cloud's bounds/origin; `uploadStatus.outcome === 'failed'` when the
   * device cannot hold it (nothing is drawn then). Optional so hosts bundling an
   * older SDK degrade gracefully.
   */
  loadGaussianSplatsSog?(metaUrl: string, options?: GaussianSplatSogOptions): Promise<GaussianSplatInfo | undefined>;
  /**
   * Stream a Streamed SOG scene (`lod-meta.json`) chunk by chunk straight to the
   * GPU, so scenes of tens of millions of splats load without ever holding the
   * whole cloud in memory. Same result contract as {@link loadGaussianSplatsSog}.
   */
  loadGaussianSplatsStreamed?(lodMetaUrl: string, options?: GaussianSplatSogOptions): Promise<GaussianSplatInfo | undefined>;
  /** Remove the uploaded (scene) Gaussian splat cloud. */
  clearGaussianSplats?(): void;
  /**
   * Show/hide the static scene (point cloud + splats + ground mesh) without
   * discarding GPU buffers, so a host can hide/show the scene or toggle 2D/3D
   * with no re-decode/re-upload. Dynamic actors (NPC/ego) are unaffected.
   */
  setStaticSceneVisible?(visible: boolean): void;
  /**
   * Show/hide ONLY the static scene's Gaussian splats, leaving its point cloud
   * and ground mesh subject to {@link setStaticSceneVisible}. Lets a host keep a
   * 2D ground mesh on screen while hiding the reconstructed cloud, without
   * discarding the splats' GPU buffers (so re-showing needs no re-decode).
   */
  setSceneSplatsVisible?(visible: boolean): void;
  /**
   * Upload the dynamic actor (NPC + ego) Gaussian splat cloud into a buffer
   * separate from the static scene cloud ({@link uploadGaussianSplats}), so
   * per-frame actor updates never re-upload/re-sort the (large) scene splats.
   * Same packed layout + arguments as {@link uploadGaussianSplats}. Optional so
   * hosts bundling an older SDK degrade gracefully (fall back to the shared
   * scene buffer).
   */
  uploadActorGaussianSplats?(
    data: Uint32Array,
    shDegree: number,
    layoutVersion: number,
    sampleMode?: SplatSampleMode,
    quality?: number,
    renderMode?: SplatRenderMode,
  ): SplatUploadStatus;
  /** Remove the uploaded actor (NPC + ego) Gaussian splat cloud. */
  clearActorGaussianSplats?(): void;

  // ── Instanced actor splat API (GPU-persistent per-model buffers) ──────
  /**
   * Upload a model's packed splat data (full SH) once, keyed by URL.
   * No-op for duplicate URLs.  Must be called before the URL appears in
   * any {@link updateActorSplatInstances} call.
   */
  uploadActorModel?(url: string, data: Uint32Array, degree?: number): void;
  /**
   * Per-frame instanced actor update.  Only M×48 bytes written to GPU per
   * frame (transforms buffer) plus an off-thread O(N×3) sort.
   *
   * `temperature` / `saturation` / `brightness` grade the model's colour in the
   * vertex stage; omitting them (or passing 0 / 1 / 0) renders it as authored.
   */
  updateActorSplatInstances?(instances: readonly {
    url: string;
    cos_yaw: number; sin_yaw: number;
    hw: number; hz: number;
    px: number; py: number; pz: number;
    temperature?: number; saturation?: number; brightness?: number;
  }[]): void;
  /** Release all instanced actor GPU buffers. */
  clearActorSplatInstances?(): void;
  /**
   * Enable/disable the per-frame GPU compute depth sort for Gaussian splats
   * (scene + actor). When on (and the texture-array path + compute are
   * available) splats are sorted on the GPU inside the render encoder with zero
   * latency, eliminating the worker-sort lag that blurs continuous chase /
   * front-cam trajectory playback. Falls back to the CPU worker sort on
   * unsupported devices. Optional so hosts bundling an older SDK degrade
   * gracefully.
   */
  setSplatGpuSort?(enabled: boolean): void;
  /**
   * Enable/disable culling of splats outside the view frustum in the GPU sort
   * (default on; lossless for a settled camera). Optional so hosts bundling an
   * older SDK degrade gracefully.
   */
  setSplatFrustumCull?(enabled: boolean): void;
  /**
   * Diagnostic: splats the scene's last GPU sort kept for drawing (after frustum
   * culling), or `null` before one ran. Reads back from the GPU, so don't call per frame.
   */
  getSplatVisibleCount?(): Promise<number | null>;
  /** Smoothed GPU time of the scene splat depth sort in ms; `null` without timestamp-query support. */
  getSplatSortMs?(): number | null;
  /**
   * Show or hide the frame-timings overlay over the bottom left of the canvas. It shows
   * measurements, with no text that explains them, and draws no conclusion from them about what
   * is slow. Readings that have a reference come with a verdict: FPS (full / dropping /
   * stuttering, against a full 60 fps), and how much of the time the GPU is busy, at most 100%
   * like the utilization of a system monitor (its time per drawn frame times the frames drawn per
   * second; normal below 50%, high from 50%, full from 85%), with its time per frame. Plus a
   * graph of the frame rate of the last 180 drawn frames (60 fps at the top, a line at 30, bars
   * coloured like the FPS verdict). When some frames reuse the cached static layer, the overlay
   * says how many. A scene with Gaussian splats also gets a row with the splats drawn (read back
   * from the GPU a few times a second) and loaded (growing while a streamed scene arrives), and
   * one with the time of a GPU depth sort, which has no verdict. Below those: an estimate of
   * the GPU memory the renderer holds (the sizes of the buffers and textures it created;
   * WebGPU has no real figure), and the frames of the last ten seconds that took over 50 ms to
   * produce (Chromium only; one without a script can also be the GPU waiting).
   * GPU time needs `timestamp-query` (the overlay says so without it) and costs a small readback
   * per frame, so it is off by default. The overlay only advances on drawn frames: a host that
   * renders on demand sees it update while the scene changes (one frame is drawn when it is
   * switched on).
   *
   * `options.locale` is the host's language: `zh*` for Chinese, anything else for English; the
   * browser's language when omitted. Optional so hosts bundling an older SDK degrade gracefully.
   */
  setPerfOverlay?(enabled: boolean, options?: { locale?: string }): void;
  /**
   * Cap the static scene's drawn splats at about `maxSplats` while the camera
   * moves: small on-screen splats are thinned, and a settled camera re-renders
   * at full quality. `0` (default) keeps every splat always. Optional so hosts
   * bundling an older SDK degrade gracefully.
   */
  setSplatInteractiveBudget?(maxSplats: number): void;
  /**
   * Keep the budgeted (thinned) splat order while content animates under a still
   * camera, e.g. preview/trajectory playback: without it a settled camera draws
   * every splat each frame, which on a 60M+ scene costs seconds per frame. Set
   * `true` when playback starts and `false` when it stops (which re-renders at
   * full quality). Needs `setSplatInteractiveBudget`; no effect on a cloud that
   * fits the budget. Optional so hosts bundling an older SDK degrade gracefully.
   */
  setSplatInteractiveHold?(hold: boolean): void;
  /**
   * Cap the static scene's drawn splats at about `maxSplats` once the camera
   * settles too (smallest on-screen splats thinned). A 60M+ scene at full quality
   * can take seconds per frame, long enough for the OS to reset the GPU. `0`
   * (default) keeps full quality. Needs `setSplatInteractiveBudget`. Optional so
   * hosts bundling an older SDK degrade gracefully.
   */
  setSplatSettledBudget?(maxSplats: number): void;
  /**
   * Enable/disable the static scene's depth-only occluder pass, which makes
   * dynamic actor (NPC/ego) splats hide behind the scene's opaque surfaces
   * (buildings, trees, walls) instead of always compositing on top.
   */
  setSplatOccluderDepth?(
    enabled: boolean,
    options?: { alphaMin?: number; sigma?: number; depthBias?: number },
  ): void;
  /**
   * Budget the merged actor (NPC/ego) splat total across all instances; beyond
   * it every instance is thinned proportionally. `0` (the default) derives a
   * budget from the device's WebGPU buffer limits, so opponents keep their
   * source resolution whenever the hardware can hold the merged cloud.
   */
  setActorSplatBudget?(maxTotal: number): void;
  /**
   * Subscribe to "an asynchronous splat depth sort just landed" notifications.
   * The CPU worker sort delivers its order (and frustum-visible count) one or
   * more frames after the camera moved, so a host that renders on demand keeps
   * showing the pre-sort frame (wrong blend order, stale visible count) until
   * something else repaints — the "nudge the mouse and it looks right again"
   * symptom. Repaint one frame from this callback. Pass `null` to unsubscribe.
   */
  onSplatOrderChanged?(callback: (() => void) | null): void;

  /**
   * Subscribe to "the minimum on-screen line width changed, re-generate and
   * re-upload lane-line/object geometry" notifications, fired (debounced)
   * whenever the camera zoom changes enough to require a different minimum
   * width for thin lane marks / crosswalk stripes / area outlines to stay
   * visible (MSAA is disabled, so sub-pixel geometry can otherwise drop out
   * at low zoom). The adapter keeps the underlying WASM minimum-width value
   * in sync automatically; this callback only exists so the host knows when
   * to re-call `generate_lane_line_vertices` / `generate_object_vertices` and
   * re-upload, since the SDK doesn't own the host's project data to do this
   * itself. Pass `null` to unsubscribe. Optional so hosts bundling an older
   * SDK degrade gracefully (no gap-avoidance without this wiring).
   */
  onLineWidthRefreshNeeded?(callback: (() => void) | null): void;
}

/** WASM compute contract consumed by rnk-next. */
export interface WorldEditorWasm {
  parse_opendrive(xml: string): WorldEditorProject;
  generate_road_vertices(projectJson: string, sampleStep: number, colorMode: string): Float32Array;
  generate_lane_line_vertices(projectJson: string, sampleStep: number): Float32Array;
  /** Lane marks at native width, 11 floats per vertex (see `uploadLaneLineRibbonVertices`). */
  generate_lane_line_ribbon_vertices?(projectJson: string, sampleStep: number): Float32Array;
  generate_single_road_vertices(
    roadJson: string,
    sampleStep: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ): Float32Array;
  set_project_cache(projectJson: string): void;
  update_cached_road(roadJson: string): void;
  pick_lane_at_point_cached(x: number, y: number, threshold: number): LanePick | null;
  generate_lane_highlight_vertices(
    roadId: string,
    sectionIndex: number,
    laneId: number,
    sampleStep: number,
  ): Float32Array;
  get_project_bounds(projectJson: string): ProjectBounds;

  // ── Map feature geometry generators ──────────────────────────────────────
  /** Junction surface polygons. */
  generate_junction_vertices(projectJson: string): Float32Array;
  /** Lane boundary lines. */
  generate_lane_boundary_vertices(projectJson: string, sampleStep: number): Float32Array;
  /** Road center / reference lines. */
  generate_center_line_vertices(projectJson: string, sampleStep: number): Float32Array;
  /** Painted road markings (arrows, stop lines, diamond markers). */
  generate_signal_paint_vertices(projectJson: string, sampleStep: number): Float32Array;
  /** Road object polygons (crosswalks, parking spaces, guardrails, etc.). */
  generate_object_vertices(projectJson: string): Float32Array;
  /** Sprite/paint metadata for textured billboard rendering (signs / lights). */
  generate_sprite_data(projectJson: string): SpriteDataResult;
  /**
   * Set the minimum world-space width (metres) enforced on thin lane-mark /
   * crosswalk-stripe / area-outline geometry so it doesn't drop below the
   * rasterizer's single-sample coverage at low zoom (MSAA is disabled). The
   * adapter's renderer already keeps this synced to camera zoom automatically
   * (see {@link WorldEditorRenderer.onLineWidthRefreshNeeded}); call this
   * directly only for manual control. Optional so hosts bundling an older
   * SDK degrade gracefully.
   */
  set_min_line_width_m?(width_m: number): void;

  // ── Point cloud parsing (logsim scene mesh) ─────────────────────────
  /** Parse a point-cloud file (`pcd`/`ply`/`xyz`) and return an opaque handle. */
  load_point_cloud(bytes: Uint8Array, format: string): number;
  /** Free a registered cloud and its derived data. */
  free_point_cloud(handle: number): void;
  /** Summary `{ count, origin, min, max, has_intensity, has_rgb }` of a cloud. */
  point_cloud_summary(handle: number): {
    count: number;
    origin: [number, number, number];
    min: [number, number, number];
    max: [number, number, number];
    has_intensity: boolean;
    has_rgb: boolean;
  };
  /** Interleaved render buffer `[x,y,z,r,g,b, ...]`, decimated to `maxPoints`. */
  point_cloud_render_buffer(handle: number, colorMode: string, maxPoints: number): Float32Array;

  // ── 3D Gaussian Splatting parsing (WASM registry) ────────────────────
  /**
   * Parse a 3DGS `.ply` and return an opaque handle. `maxSplats` (optional)
   * caps the parsed splat count via stride sampling to bound memory on large
   * clouds; omit to keep every splat.
   */
  load_gaussian_splats(bytes: Uint8Array, maxSplats?: number): number;
  /** Free a registered Gaussian splat cloud. */
  free_gaussian_splats(handle: number): void;
  /** Versioned f32-transform/f16-opacity-SH instance buffer. */
  gaussian_splat_buffer_sh(handle: number): Uint32Array;
  /** Versioned packed-layout metadata for a splat cloud. */
  gaussian_splat_meta(handle: number): {
    count: number;
    sourceCount: number;
    shDegree: number;
    shStride: number;
    layoutVersion: number;
    layoutName: string;
    origin: [number, number, number];
    min: [number, number, number];
    max: [number, number, number];
  };
  // ── SOG decoding (WebP images -> packed layout v2; see sogLoader.ts) ──
  /** Parse a SOG `meta.json` and open a decode session. */
  sog_open?(metaJson: string): number;
  /** Image file names the session still needs. */
  sog_required_files?(handle: number): string[];
  /** Decode one lossless WebP image of the session. */
  sog_add_image?(handle: number, name: string, bytes: Uint8Array): void;
  /** Decode the session; returns a Gaussian handle readable via `gaussian_splat_*`. */
  sog_decode?(handle: number, origin?: Float64Array | null): number;
  /** Discard a decode session. */
  sog_free?(handle: number): void;
}

/** GeoZ importer contract consumed by rnk-next. */
export interface WorldEditorGeoZ {
  importGeoZ(buffer: ArrayBuffer | Uint8Array, fileName?: string): Promise<WorldEditorProject>;
}

/** Full SDK injected into rnk-next at runtime. */
export interface WorldEditorSdk {
  createRenderer(): WorldEditorRenderer;
  wasm: WorldEditorWasm;
  geoz: WorldEditorGeoZ;
}

/** Options for {@link createWorldEditorSdk}. */
export interface CreateWorldEditorSdkOptions {
  /**
   * Location of the WASM binary. When the SDK is bundled and vendored into
   * another app, the package-relative default path is no longer valid, so the
   * host should pass an explicit URL (fetched) or pre-fetched bytes/module.
   * Defaults to the package-relative `we_wasm_bg.wasm`.
   */
  wasmInput?: string | URL | Request | ArrayBuffer | Uint8Array | WebAssembly.Module;
}

/** Highlight color used by the host (teal 0x52d8ba), normalized to 0..1. */
const HIGHLIGHT_RGBA: [number, number, number, number] = [0x52 / 255, 0xd8 / 255, 0xba / 255, 1];

/** Road vertex layout: x, y, z, r, g, b, a. */
const ROAD_VERTEX_STRIDE = 7;

/** Default color mode requested from the WASM point-cloud render buffer. */
const DEFAULT_POINT_CLOUD_COLOR_MODE = 'elevation';
/** Default point budget after WASM stride decimation. */
const DEFAULT_POINT_CLOUD_MAX_POINTS = 2_000_000;
/** Explicit parse cap used only when the SDK caller selects decimated mode. */
const DEFAULT_SPLAT_LOAD_BUDGET = 4_000_000;

/** Infer a point-cloud format string from a URL's file extension. */
function inferPointCloudFormat(url: string): string {
  const clean = url.split(/[?#]/)[0] ?? url;
  const dot = clean.lastIndexOf('.');
  const ext = dot >= 0 ? clean.slice(dot + 1).toLowerCase() : '';
  if (ext === 'glb' || ext === 'gltf') return 'glb';
  return ext === 'pcd' || ext === 'xyz' ? ext : 'ply';
}

/** Coerce an unknown value to a finite `[x, y, z]` triple, defaulting to zero. */
function asTriple(v: unknown): [number, number, number] {
  return Array.isArray(v) && v.length === 3
    ? [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0]
    : [0, 0, 0];
}

/**
 * Expand an interleaved 6-float point buffer `[x,y,z,r,g,b, ...]` (as produced
 * by we-wasm `point_cloud_render_buffer`) into the renderer's 7-float point
 * layout `[x,y,z,r,g,b,a, ...]`, setting alpha to 1.
 */
function expandPointCloudTo7(src: Float32Array): Float32Array {
  const pointCount = Math.floor(src.length / 6);
  const dst = new Float32Array(pointCount * 7);
  for (let i = 0; i < pointCount; i++) {
    const s = i * 6;
    const d = i * 7;
    dst[d] = src[s]!;
    dst[d + 1] = src[s + 1]!;
    dst[d + 2] = src[s + 2]!;
    dst[d + 3] = src[s + 3]!;
    dst[d + 4] = src[s + 4]!;
    dst[d + 5] = src[s + 5]!;
    dst[d + 6] = 1;
  }
  return dst;
}

/** Wrap a {@link ViewportRenderer} as the rnk-next renderer contract. */
function adaptRenderer(wasm: WasmModule, sogWasmSource?: SogWasmSource): WorldEditorRenderer {
  const renderer = new ViewportRenderer();
  // Independent npc-actors plugin: owns box/trajectory geometry + ground picking.
  const actorLayer = new CaseActorLayer();
  let canvasRef: HTMLCanvasElement | null = null;
  // The running LOD stream of the scene splats; any other scene upload replaces and so stops it.
  let activeLodStream: LodStreamHandle | null = null;
  const stopLodStream = (): void => {
    activeLodStream?.dispose();
    activeLodStream = null;
  };
  // Compiles the GPU sort pipelines while the scene downloads, so the first sorted frame does not stall on them.
  const warmSplatSort = (): void => {
    try {
      renderer.warmSplatGpuSort().catch(() => undefined);
    } catch {
      // No GPU device yet: the first sorted frame builds the pipelines itself.
    }
  };

  /** Convert page-space client coordinates to canvas-relative pixels. */
  const toCanvasXY = (clientX: number, clientY: number): [number, number] => {
    if (!canvasRef) return [clientX, clientY];
    const rect = canvasRef.getBoundingClientRect();
    return [clientX - rect.left, clientY - rect.top];
  };

  // ── Minimum on-screen line width (shared with useMinLineWidthSync.ts) ─────────
  // Keeps the WASM-side minimum enforced on thin crosswalk-stripe / area-outline
  // (and legacy 7-float lane-mark) geometry in sync with zoom. This adapter
  // doesn't own the host's project data, so it only keeps the WASM value
  // current and notifies via `onLineWidthRefreshNeeded` so the host can re-call
  // `generate_object_vertices` / `generate_lane_line_vertices`.
  let onLineWidthRefreshNeeded: (() => void) | null = null;
  const lineWidthSync = createMinLineWidthSync((widthM) => {
    wasm.set_min_line_width_m(widthM);
    onLineWidthRefreshNeeded?.();
  });
  renderer.setLineWidthScaleCallback(({ mpp }) => lineWidthSync.update(mpp));
  // Seed immediately (no debounce) so the first host-side generation already
  // uses the right width instead of waiting for a subsequent zoom change.
  lineWidthSync.seed(renderer.getLineMetersPerPixel());

  return {
    async init(canvas: HTMLCanvasElement): Promise<boolean> {
      // Match the backing store to the element's layout size so the first frame
      // is correctly sized (the host drives subsequent resizes).
      if (canvas.clientWidth > 0 && canvas.clientHeight > 0) {
        canvas.width = Math.max(1, Math.round(canvas.clientWidth * renderer.getPixelRatio()));
        canvas.height = Math.max(1, Math.round(canvas.clientHeight * renderer.getPixelRatio()));
      }
      canvasRef = canvas;
      const ok = await renderer.init(canvas);
      if (ok) {
        renderer.setDimension('2d');
        lineWidthSync.seed(renderer.getLineMetersPerPixel());
      }
      return ok;
    },
    dispose: () => {
      stopLodStream();
      renderer.setLineWidthScaleCallback(null);
      lineWidthSync.dispose();
      onLineWidthRefreshNeeded = null;
      renderer.dispose();
    },
    render: () => renderer.render(),
    markSceneDirty: () => renderer.markSceneDirty(),
    resize: (width, height) => {
      renderer.resize(width, height);
      return Promise.resolve();
    },
    setPixelRatio: (ratio) => renderer.setPixelRatio(ratio),
    setDimension: (dimension) => renderer.setDimension(dimension),
    set2DView: (centerX, centerY, metersPerPixel) => renderer.set2DView(centerX, centerY, metersPerPixel),
    uploadRoadVertices: (data) => renderer.uploadRoadVertices(data),
    uploadLaneLineVertices: (data) => renderer.uploadLaneLineVertices(data),
    uploadLaneLineRibbonVertices: (data) => renderer.uploadLaneLineRibbonVertices(data),
    uploadHighlightVertices: (data) => renderer.uploadHighlightVertices(data),
    clearHighlight: () => renderer.clearHighlight(),
    unprojectToGround: (screenX, screenY) => {
      const [sx, sy] = toCanvasXY(screenX, screenY);
      return renderer.unprojectToGround(sx, sy);
    },
    unprojectToPlane: (screenX, screenY, worldZ) => {
      const [sx, sy] = toCanvasXY(screenX, screenY);
      return renderer.unprojectToPlane(sx, sy, worldZ);
    },
    projectWorldToScreen: (worldX, worldY, worldZ) => {
      // The renderer answers in canvas-relative pixels; hosts position DOM
      // overlays in page space, so add the canvas rect offset back.
      const p = renderer.projectWorldToScreen(worldX, worldY, worldZ);
      if (!p) return null;
      const rect = canvasRef?.getBoundingClientRect();
      return rect ? { x: p.x + rect.left, y: p.y + rect.top } : p;
    },
    fitToVertices: (data) => renderer.fitToVertices(data),
    toDataURL: () => renderer.toDataURL(),

    setShowGrid: (show) => renderer.setShowGrid(show),
    setShowAxis: (show) => renderer.setShowAxis(show),
    setClearColor: (r, g, b, a) => renderer.setClearColor(r, g, b, a),
    uploadSpriteData: (sprites) => renderer.uploadSpriteData(sprites),
    uploadPaintData: (paints) => renderer.uploadPaintData(paints),
    uploadOverlayVertices: (data) => renderer.uploadOverlayVertices(data),
    getTextureManager: () => renderer.getTextureManager(),
    waitForManifest: () => renderer.waitForManifest(),

    // ── Case-actor plugin wiring ─────────────────────────────────────────────
    uploadActorBoxes: (boxes: CaseActorBox[]) => {
      actorLayer.setBoxes(boxes);
      renderer.uploadActorVertices(actorLayer.boxVertices());
      renderer.uploadActorOverlayVertices(actorLayer.overlayBoxVertices());
    },
    clearActorBoxes: () => {
      actorLayer.clear();
      renderer.uploadActorVertices(new Float32Array(0));
      renderer.uploadActorOverlayVertices(new Float32Array(0));
      renderer.uploadPathVertices(new Float32Array(0));
    },
    setActorBoxWireframe: (enabled: boolean) => {
      actorLayer.setWireframe(enabled);
      renderer.uploadActorVertices(actorLayer.boxVertices());
      renderer.render();
    },
    setActorBoxStyle: (style: Partial<ActorBoxStyle>) => {
      actorLayer.setBoxStyle(style);
      renderer.uploadActorVertices(actorLayer.boxVertices());
      renderer.uploadActorOverlayVertices(actorLayer.overlayBoxVertices());
      renderer.markSceneDirty();
    },
    setActorBoxEdgeWidth: (meters: number) => {
      actorLayer.setEdgeHalfWidth(meters / 2);
    },
    setPathWidth: (meters: number) => {
      actorLayer.setPathHalfWidth(meters / 2);
    },
    setActorDepthWrite: (enabled: boolean) => renderer.setActorDepthWrite(enabled),
    uploadPathLines: (segments: Float32Array) => {
      actorLayer.setPathSegments(segments);
      renderer.uploadPathVertices(actorLayer.pathVertices());
    },
    pickActor: (clientX: number, clientY: number) => {
      const [sx, sy] = toCanvasXY(clientX, clientY);
      // Height-aware pick: intersect the click ray with each box's own centre
      // height rather than the Z=0 ground, so elevated 3D boxes are hit where
      // they visually appear instead of at their parallax-shifted ground shadow.
      const id = actorLayer.pickAtScreen((worldZ) => renderer.unprojectToPlane(sx, sy, worldZ));
      return id ? { id } : null;
    },
    cameraBeginDrag: (button, event) => renderer.cameraBeginDrag(button, event),
    cameraUpdateDrag: (event) => renderer.cameraUpdateDrag(event),
    cameraEndDrag: () => renderer.cameraEndDrag(),
    cameraWheel: (deltaY) => renderer.cameraWheel(deltaY),
    setCameraInputRendersFrame: (enabled) => renderer.setCameraInputRendersFrame(enabled),
    setStaticLayerCache: (enabled) => renderer.setStaticLayerCache(enabled),
    roamMove: (forward, right, up, dt, sprint) => renderer.roamMove(forward, right, up, dt, sprint),
    getOrbitPivot: () => renderer.getOrbitPivot(),
    getCameraPose: () => renderer.getCameraPose(),
    is3DCameraReady: () => renderer.is3DCameraReady(),
    setRightDragAction: (action) => renderer.setRightDragAction(action),
    frameScene3D: (minX, minY, maxX, maxY) => renderer.frameScene3D(minX, minY, maxX, maxY),
    centerCamera3D: (x, y) => renderer.centerCamera3D(x, y),
    setChaseCam3D: (x, y, z, yaw, behindDist, height, lookAheadDist) =>
      renderer.setChaseCam3D(x, y, z, yaw, behindDist, height, lookAheadDist),
    setFrontCam3D: (x, y, z, yaw) => renderer.setFrontCam3D(x, y, z, yaw),
    setChaseCameraActive: (active) => renderer.setChaseCameraActive(active),

    // ── Point cloud wiring (6-float wasm buffer → 7-float renderer layout) ────
    loadPointCloud: async (
      url: string,
      options?: PointCloudLoadOptions,
    ): Promise<PointCloudInfo | undefined> => {
      const format = options?.format ?? inferPointCloudFormat(url);
      const colorMode = options?.colorMode ?? DEFAULT_POINT_CLOUD_COLOR_MODE;
      const maxPoints = options?.maxPoints ?? DEFAULT_POINT_CLOUD_MAX_POINTS;

      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to fetch point cloud (${response.status}): ${url}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      // The WASM parser subtracts the file's first vertex from every point (its
      // `origin`), so the render buffer is origin-relative. Parse that first
      // vertex directly (authoritative, independent of the WASM summary) so the
      // trajectory can be shifted into the same render frame.
      const parsedOrigin = format === 'ply' ? parsePlyFirstVertex(bytes) : undefined;

      // A GLB scene mesh (e.g. `road_mesh.glb`) is an indexed, vertex-colored
      // triangle surface — render it as an opaque ground surface rather than a
      // point cloud so its baked colors (asphalt, lane paint, crosswalks) show.
      // The exporter keeps coordinates origin-relative and Z-up, so no shift or
      // axis swap is applied (scene origin stays at 0).
      if (format === 'glb' || isGlb(bytes)) {
        const mesh = parseGlbMesh(bytes);
        renderer.uploadGroundMeshIndexed(mesh.vertices, mesh.indices);
        renderer.uploadPointCloudVertices(new Float32Array(0));
        const origin: [number, number, number] = [0, 0, 0];
        actorLayer.setSceneOrigin(origin);
        renderer.uploadActorVertices(actorLayer.boxVertices());
        renderer.uploadActorOverlayVertices(actorLayer.overlayBoxVertices());
        renderer.uploadPathVertices(actorLayer.pathVertices());
        renderer.render();
        return { count: mesh.vertexCount, min: mesh.min, max: mesh.max, origin };
      }

      let handle: number | undefined;
      try {
        handle = wasm.load_point_cloud(bytes, format);
        const buffer = wasm.point_cloud_render_buffer(handle, colorMode, maxPoints);
        const summary = wasm.point_cloud_summary(handle);
        renderer.uploadPointCloudVertices(expandPointCloudTo7(buffer));

        // Scene render origin = the shift the WASM applied = absolute(point0) −
        // rendered(point0). This auto-detects whether the WASM subtracted the
        // origin (buffer starts near 0 → shift = firstVertex) or kept it
        // absolute (shift = 0), independent of the summary's origin field.
        let origin: [number, number, number];
        if (parsedOrigin && buffer.length >= 3 && parsedOrigin.every((v) => Number.isFinite(v))) {
          origin = [
            parsedOrigin[0] - (buffer[0] ?? 0),
            parsedOrigin[1] - (buffer[1] ?? 0),
            parsedOrigin[2] - (buffer[2] ?? 0),
          ];
        } else {
          origin = asTriple(summary?.origin);
        }

        // Adopt the origin so already-uploaded actor boxes / paths (absolute)
        // re-render into the cloud's origin-relative frame and stay aligned.
        actorLayer.setSceneOrigin(origin);
        renderer.uploadActorVertices(actorLayer.boxVertices());
        renderer.uploadActorOverlayVertices(actorLayer.overlayBoxVertices());
        renderer.uploadPathVertices(actorLayer.pathVertices());
        renderer.render();

        return {
          count: summary?.count ?? 0,
          min: asTriple(summary?.min),
          max: asTriple(summary?.max),
          origin,
        };
      } finally {
        if (handle !== undefined) wasm.free_point_cloud(handle);
      }
    },
    uploadPointCloud: (data: Float32Array) => {
      renderer.uploadPointCloudVertices(expandPointCloudTo7(data));
    },
    clearPointCloud: () => {
      renderer.uploadPointCloudVertices(new Float32Array(0));
      renderer.clearGroundMesh();
      // Drop the scene origin so actors return to their absolute frame.
      actorLayer.setSceneOrigin([0, 0, 0]);
      renderer.uploadActorVertices(actorLayer.boxVertices());
      renderer.uploadActorOverlayVertices(actorLayer.overlayBoxVertices());
      renderer.uploadPathVertices(actorLayer.pathVertices());
      renderer.render();
    },
    uploadGroundMeshIndexed: (vertexData: Float32Array, indices: Uint32Array) => {
      renderer.uploadGroundMeshIndexed(vertexData, indices);
      renderer.render();
    },
    clearGroundMesh: () => {
      renderer.clearGroundMesh();
      renderer.render();
    },
    uploadEgoMeshIndexed: (vertexData: Float32Array, indices: Uint32Array) => {
      renderer.uploadEgoMeshIndexed(vertexData, indices);
      renderer.render();
    },
    clearEgoMesh: () => {
      renderer.clearEgoMesh();
      renderer.render();
    },
    uploadActorPointCloud: (data: Float32Array) => {
      renderer.uploadActorPointCloudVertices(expandPointCloudTo7(data));
    },
    clearActorPointCloud: () => {
      renderer.uploadActorPointCloudVertices(new Float32Array(0));
    },
    loadGaussianSplats: async (
      url: string,
      sampleMode?: SplatSampleMode,
      quality?: number,
      renderMode: SplatRenderMode = 'full',
    ): Promise<GaussianSplatInfo | undefined> => {
      stopLodStream();
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to fetch Gaussian splats (${response.status}): ${url}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      // Parse in the WASM registry, read the view-dependent SH buffer + metadata,
      // upload as splats, then free the handle (the GPU buffer is now owned by
      // the renderer). Handle is freed even if the upload throws. Large clouds
      // Full mode does not silently parse-decimate. The cap is passed only when
      // the host explicitly requests decimated mode.
      const handle = wasm.load_gaussian_splats(
        bytes,
        renderMode === 'decimated' ? DEFAULT_SPLAT_LOAD_BUDGET : undefined,
      );
      try {
        const meta = wasm.gaussian_splat_meta(handle);
        const buffer = wasm.gaussian_splat_buffer_sh(handle);
        assertGaussianSplatLayout(meta, buffer);
        const uploadStatus = renderer.uploadGaussianSplats(
          buffer,
          meta.shDegree,
          meta.layoutVersion,
          sampleMode,
          quality,
          renderMode,
          meta.sourceCount,
        );
        renderer.render();
        return {
          count: meta.count,
          min: asTriple(meta.min),
          max: asTriple(meta.max),
          origin: asTriple(meta.origin),
          shDegree: meta.shDegree,
          layoutVersion: meta.layoutVersion,
          uploadStatus,
        };
      } finally {
        wasm.free_gaussian_splats(handle);
      }
    },
    uploadGaussianSplats: (
      data: Uint32Array,
      shDegree: number,
      layoutVersion: number,
      sampleMode?: SplatSampleMode,
      quality?: number,
      renderMode?: SplatRenderMode,
    ) => {
      stopLodStream();
      return renderer.uploadGaussianSplats(
        data,
        shDegree,
        layoutVersion,
        sampleMode,
        quality,
        renderMode,
      );
    },
    getGaussianSplatUploadStatus: () => renderer.getGaussianSplatUploadStatus(),
    loadGaussianSplatsSog: async (metaUrl, options) => {
      stopLodStream();
      warmSplatSort();
      const sogWasm = wasm as unknown as SogWasm;
      const decoding = await openSogDecoderFor(sogWasm, sogWasmSource, false, options ?? {}, loadSogWorkerFactory);
      try {
        return await loadSogIntoRenderer(sogWasm, renderer, metaUrl, options, decoding);
      } finally {
        decoding.dispose();
      }
    },
    loadGaussianSplatsStreamed: async (lodMetaUrl, requested) => {
      stopLodStream();
      warmSplatSort();
      let options = requested;
      if (options?.lodStreaming && !(await supportsLodStreaming(lodMetaUrl, options.signal))) {
        console.info('[Splat] Scene has a single LOD level; loading it whole instead of LOD streaming');
        options = { ...options, lodStreaming: false };
      }
      const sogWasm = wasm as unknown as SogWasm;
      const decoding = await openSogDecoderFor(sogWasm, sogWasmSource, true, options ?? {}, loadSogWorkerFactory);
      if (options?.lodStreaming) {
        // The decoder pool serves the stream for as long as it runs, so it is released with it.
        let info: GaussianSplatInfo;
        try {
          info = await loadLodStreamedIntoRenderer(sogWasm, renderer, lodMetaUrl, options, decoding);
        } catch (error) {
          decoding.dispose();
          throw error;
        }
        const stream = info.lodStream;
        if (!stream) {
          decoding.dispose();
          return info;
        }
        const wrapped: LodStreamHandle = {
          ...stream,
          dispose: () => {
            stream.dispose();
            decoding.dispose();
            if (activeLodStream === wrapped) activeLodStream = null;
          },
        };
        activeLodStream = wrapped;
        return { ...info, lodStream: wrapped };
      }
      try {
        return await loadStreamedSogIntoRenderer(sogWasm, renderer, lodMetaUrl, options, decoding);
      } finally {
        decoding.dispose();
      }
    },
    clearGaussianSplats: () => {
      stopLodStream();
      renderer.clearGaussianSplats();
    },
    setStaticSceneVisible: (visible: boolean) => {
      renderer.setStaticSceneVisible(visible);
    },
    setSceneSplatsVisible: (visible: boolean) => {
      renderer.setSceneSplatsVisible(visible);
    },
    uploadActorGaussianSplats: (
      data: Uint32Array,
      shDegree: number,
      layoutVersion: number,
      sampleMode?: SplatSampleMode,
      quality?: number,
      renderMode?: SplatRenderMode,
    ) => {
      return renderer.uploadActorGaussianSplats(
        data,
        shDegree,
        layoutVersion,
        sampleMode,
        quality,
        renderMode,
      );
    },
    clearActorGaussianSplats: () => {
      renderer.clearActorGaussianSplats();
    },
    uploadActorModel: (url: string, data: Uint32Array, degree?: number) => {
      renderer.uploadActorModel(url, data, degree);
    },
    updateActorSplatInstances: (instances) => {
      renderer.updateActorSplatInstances(instances);
    },
    clearActorSplatInstances: () => {
      renderer.clearActorSplatInstances();
    },
    setSplatGpuSort: (enabled: boolean) => {
      renderer.setSplatGpuSort(enabled);
    },
    setSplatFrustumCull: (enabled: boolean) => {
      renderer.setSplatFrustumCull(enabled);
    },
    getSplatVisibleCount: () => renderer.getSplatVisibleCount(),
    getSplatSortMs: () => renderer.getSplatSortMs(),
    setPerfOverlay: (enabled: boolean, options?: { locale?: string }) => {
      renderer.setPerfOverlay(enabled, options);
    },
    setSplatInteractiveBudget: (maxSplats: number) => {
      renderer.setSplatInteractiveBudget(maxSplats);
    },
    setSplatInteractiveHold: (hold: boolean) => {
      renderer.setSplatInteractiveHold(hold);
    },
    setSplatSettledBudget: (maxSplats: number) => {
      renderer.setSplatSettledBudget(maxSplats);
    },
    setSplatOccluderDepth: (enabled, options) => {
      renderer.setSplatOccluderDepth(enabled, options);
    },
    setActorSplatBudget: (maxTotal: number) => {
      renderer.setActorSplatBudget(maxTotal);
    },
    onSplatOrderChanged: (callback) => {
      renderer.onSplatOrderChanged(callback);
    },
    onLineWidthRefreshNeeded: (callback) => {
      onLineWidthRefreshNeeded = callback;
    },
  };
}

/** Compute planar bounds from a road vertex buffer (stride 7: xyz + rgba). */
function boundsFromRoadVertices(verts: Float32Array): ProjectBounds | null {
  if (!verts || verts.length < ROAD_VERTEX_STRIDE) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 2 < verts.length; i += ROAD_VERTEX_STRIDE) {
    const x = verts[i]!;
    const y = verts[i + 1]!;
    const z = verts[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!isFinite(minX)) return null;
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

/** Locate a road object inside a parsed project by id. */
function findRoad(projectJson: string, roadId: string): unknown | null {
  try {
    const project = JSON.parse(projectJson) as { roads?: Array<{ id?: string }> };
    const road = project.roads?.find((r) => r.id === roadId);
    return road ?? null;
  } catch {
    return null;
  }
}

/** Wrap the `we_wasm` bindings as the rnk-next compute contract. */
function adaptWasm(wasm: WasmModule): WorldEditorWasm {
  // The host caches the project JSON via set_project_cache; we keep a copy so
  // the lane-highlight and bounds helpers can resolve road geometry locally.
  let cachedProjectJson = '';

  return {
    parse_opendrive: (xml) => wasm.parse_opendrive(xml) as WorldEditorProject,

    generate_road_vertices: (projectJson, sampleStep, colorMode) =>
      wasm.generate_road_vertices(projectJson, sampleStep, colorMode),

    generate_lane_line_vertices: (projectJson, sampleStep) =>
      wasm.generate_lane_line_vertices(projectJson, sampleStep),

    generate_lane_line_ribbon_vertices: (projectJson, sampleStep) =>
      wasm.generate_lane_line_ribbon_vertices(projectJson, sampleStep),

    generate_single_road_vertices: (roadJson, sampleStep, r, g, b, a) =>
      wasm.generate_single_road_vertices(roadJson, sampleStep, r, g, b, a),

    set_project_cache: (projectJson) => {
      cachedProjectJson = projectJson;
      wasm.set_project_cache(projectJson);
    },

    update_cached_road: (roadJson) => {
      wasm.update_cached_road(roadJson);
      // Keep the host-side project copy consistent so highlight lookups stay
      // accurate after a single-road edit.
      if (cachedProjectJson) {
        try {
          const project = JSON.parse(cachedProjectJson) as { roads?: Array<{ id: string }> };
          const road = JSON.parse(roadJson) as { id: string };
          if (Array.isArray(project.roads)) {
            const idx = project.roads.findIndex((r) => r.id === road.id);
            if (idx >= 0) project.roads[idx] = road;
            else project.roads.push(road);
            cachedProjectJson = JSON.stringify(project);
          }
        } catch {
          // Leave the cached copy untouched on malformed input.
        }
      }
    },

    pick_lane_at_point_cached: (x, y, threshold) =>
      wasm.pick_lane_at_point_cached(x, y, threshold) as LanePick | null,

    /**
     * Per-lane highlight geometry. worldeditor-next currently exposes a
     * single-road mesh generator (not a single-lane one), so the lane's parent
     * road is highlighted — a faithful, low-cost approximation of the legacy
     * hover behavior. (A dedicated `generate_single_lane_vertices` could be
     * added to we-wasm later for exact lane fills.)
     */
    generate_lane_highlight_vertices: (roadId, _sectionIndex, _laneId, sampleStep) => {
      const road = findRoad(cachedProjectJson, roadId);
      if (!road) return new Float32Array(0);
      return wasm.generate_single_road_vertices(
        JSON.stringify(road),
        sampleStep,
        HIGHLIGHT_RGBA[0],
        HIGHLIGHT_RGBA[1],
        HIGHLIGHT_RGBA[2],
        HIGHLIGHT_RGBA[3],
      );
    },

    /**
     * Planar project bounds. Prefer the OpenDRIVE header extents (east/west =
     * X, north/south = Y); fall back to scanning generated road geometry when
     * the header bounds are degenerate (all zero).
     */
    get_project_bounds: (projectJson): ProjectBounds => {
      try {
        const project = JSON.parse(projectJson) as {
          header?: { north: number; south: number; east: number; west: number };
        };
        const h = project.header;
        if (h && (h.east !== h.west || h.north !== h.south)) {
          return {
            minX: Math.min(h.west, h.east),
            minY: Math.min(h.south, h.north),
            minZ: 0,
            maxX: Math.max(h.west, h.east),
            maxY: Math.max(h.south, h.north),
            maxZ: 0,
          };
        }
      } catch {
        // fall through to vertex-based bounds
      }
      const verts = wasm.generate_road_vertices(projectJson, 1, 'single');
      return boundsFromRoadVertices(verts) ?? { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
    },

    generate_junction_vertices: (projectJson) => wasm.generate_junction_vertices(projectJson),

    generate_lane_boundary_vertices: (projectJson, sampleStep) =>
      wasm.generate_lane_boundary_vertices(projectJson, sampleStep),

    generate_center_line_vertices: (projectJson, sampleStep) =>
      wasm.generate_center_line_vertices(projectJson, sampleStep),

    generate_signal_paint_vertices: (projectJson, sampleStep) =>
      wasm.generate_signal_paint_vertices(projectJson, sampleStep),

    generate_object_vertices: (projectJson) => wasm.generate_object_vertices(projectJson),

    generate_sprite_data: (projectJson) =>
      wasm.generate_sprite_data(projectJson) as SpriteDataResult,

    set_min_line_width_m: (width_m) => wasm.set_min_line_width_m(width_m),

    // ── Point cloud parsing (WASM registry; JS loads once, reads buffer, frees) ──
    load_point_cloud: (bytes, format) => wasm.load_point_cloud(bytes, format),
    free_point_cloud: (handle) => wasm.free_point_cloud(handle),
    point_cloud_summary: (handle) => wasm.point_cloud_summary(handle),
    point_cloud_render_buffer: (handle, colorMode, maxPoints) =>
      wasm.point_cloud_render_buffer(handle, colorMode, maxPoints),

    // ── 3D Gaussian Splatting parsing ──
    load_gaussian_splats: (bytes, maxSplats) => wasm.load_gaussian_splats(bytes, maxSplats),
    free_gaussian_splats: (handle) => wasm.free_gaussian_splats(handle),
    gaussian_splat_buffer_sh: (handle) => wasm.gaussian_splat_buffer_sh(handle),
    gaussian_splat_meta: (handle) => wasm.gaussian_splat_meta(handle),

    // ── SOG decoding ──
    sog_open: (metaJson) => wasm.sog_open(metaJson),
    sog_required_files: (handle) => wasm.sog_required_files(handle) as string[],
    sog_add_image: (handle, name, bytes) => wasm.sog_add_image(handle, name, bytes),
    sog_decode: (handle, origin) => wasm.sog_decode(handle, origin),
    sog_free: (handle) => wasm.sog_free(handle),
  };
}

/** Wrap the GeoZ parser as the rnk-next importer contract. */
function adaptGeoZ(): WorldEditorGeoZ {
  return {
    importGeoZ: async (buffer, fileName) => {
      const content: ArrayBuffer =
        buffer instanceof Uint8Array
          ? (buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer)
          : buffer;
      return importGeoZ(content, fileName) as Promise<WorldEditorProject>;
    },
  };
}

/**
 * Build a fully-initialized worldeditor-next SDK for rnk-next. Instantiates the
 * WASM module up front so the returned synchronous WASM wrappers are safe to
 * call immediately.
 */
export async function createWorldEditorSdk(
  options?: CreateWorldEditorSdkOptions,
): Promise<WorldEditorSdk> {
  const wasm = (await import('../../wasm/pkg/we_wasm')) as WasmModule;
  // wasm-bindgen's init now only accepts a single `{ module_or_path }` object, not a bare input.
  const initInput = options?.wasmInput !== undefined ? { module_or_path: options.wasmInput } : undefined;
  await (wasm.default as unknown as (input?: unknown) => Promise<void>)(initInput);

  return {
    createRenderer: () => adaptRenderer(wasm, resolveWasmSource(options?.wasmInput)),
    wasm: adaptWasm(wasm),
    geoz: adaptGeoZ(),
  };
}

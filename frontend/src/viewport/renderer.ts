export { getSplineHandlePoints } from './splineUtils';
export type { SignalData, ObjectData, MarkingData, MouseDragAction } from './viewportTypes';
export { resolveMouseDragAction, computeGroundPanOffset } from './viewportTypes';
import { takePrewarmedGPU, returnPrewarmedGPU, buildRequiredLimits, buildRequiredFeatures } from './gpuDeviceCache';
import type { PrewarmedGPU } from './gpuDeviceCache';
import { createRenderLoop } from './renderLoop';
import type { RenderLoop } from './renderLoop';
import {
  createFrameStatsState,
  updateFrameStats,
  frameTimeToFps,
  type FrameStatsState,
  type RenderStats,
} from './renderStats';
import { PerfOverlayController } from './rendererPerf';
import type { SplatCountSource } from './perfOverlay';
import { trackGpuMemory, type GpuMemoryTally } from './gpuMemory';

/**
 * WebGPU viewport renderer.
 *
 * Renders OpenDRIVE road geometry on a <canvas> element using the WebGPU API.
 * This is the browser-native renderer that mirrors the Rust we-render crate.
 *
 * TODO(#6): Migrate data generation to we-wasm pipeline.
 *   - Vertex generation (road mesh, lane lines, junctions) should move to
 *     we-wasm's generate_road_mesh_from_json() and related WASM functions.
 *   - This file should focus on GPU rendering only, receiving pre-built vertex buffers.
 *   - See crates/we-wasm/src/lib.rs for the progressive WASM data pipeline.
 */

import type { ControlPointRef } from './tangentHandleController';
import {
  createGridPipeline as createGridPipelineFn,
  createBasicPipelines,
  createLaneLinePipeline as createLaneLinePipelineFn,
  createBillboardPipeline as createBillboardPipelineFn,
  createLaneRibbonPipeline,
  LANE_RIBBON_FLOATS,
  LANE_RIBBON_UNIFORM_FLOATS,
} from './pipelineFactory';
import { CameraController } from './cameraController';
import { MarkerRenderer } from './markerRenderer';
import { FlyKeyboardController } from './flyControls';
import type { RenderableMesh } from './markerRenderer';
import { setupRendererInput } from './rendererInputHandler';
import {
  renderFrame as renderFrameImpl,
  captureFrame as captureFrameImpl,
  disposeStaticLayerCache,
  type StaticLayerCache,
} from './rendererFrame';
import type { RendererFrameInternals } from './rendererFrame';
import {
  uploadPointCloudVertices as pcUploadPointCloudVertices,
  clearPointCloudModeBuffers as pcClearPointCloudModeBuffers,
  hasPointCloudColorMode as pcHasPointCloudColorMode,
  showPointCloudColorMode as pcShowPointCloudColorMode,
  uploadPointCloudVerticesForMode as pcUploadPointCloudVerticesForMode,
  uploadActorPointCloudVertices as pcUploadActorPointCloudVertices,
  type RendererPointCloudInternals,
} from './rendererPointCloud';
import {
  uploadGroundMeshIndexed as imUploadGroundMeshIndexed,
  clearGroundMesh as imClearGroundMesh,
  uploadEgoMeshIndexed as imUploadEgoMeshIndexed,
  clearEgoMesh as imClearEgoMesh,
  type RendererIndexedMeshInternals,
} from './rendererIndexedMesh';
import {
  createSplatRenderer,
  type SplatRenderer,
  type SplatUploadBounds,
  type SplatSampleMode,
  type SplatRenderMode,
  type SplatUploadStatus,
} from './gaussian/splatRenderer';
import type { PreparedSplatChunk } from './gaussian/splatPrepare';
import {
  ActorSplatInstancer,
  type ActorInstance,
} from './gaussian/actorSplatInstancer';
import {
  uploadMeshData,
  disposeMeshes,
  createDepthTexture,
  createMsaaTexture,
  MSAA_SAMPLE_COUNT,
} from './rendererResources';
import {
  createRoadMeshRegistry,
  applyRoadMeshUpdate,
  disposeRoadMeshRegistry,
  combineRegistryVertices,
  getRoadMeshRegistryStats,
  type RoadMeshRegistry,
  type RoadMeshIncrementalUpdate,
} from './roadMeshRegistry';
import { SpriteRenderer } from './spriteRenderer';
import type { SpriteInstance, PaintInstance } from './spriteRenderer';
import { TextureManager } from './textureManager';
import { initAssetResolver } from '../utils/assetUrl';

export interface RoadSurfaceDebugState {
  mode: 'merged' | 'registry';
  hasRoadRegistry: boolean;
  meshCount: number;
  mergedVertexCount: number;
  mergedRoadVertexCount: number;
  mergedExtrasVertexCount: number;
  registryRoadCount: number;
  registryRoadVertexCount: number;
  registryExtrasVertexCount: number;
  totalVertexCount: number;
  lastVertexDataLength: number;
}

export class ViewportRenderer {
  private device!: GPUDevice;
  private context!: GPUCanvasContext;
  private format!: GPUTextureFormat;
  private depthTexture!: GPUTexture;
  // MSAA 4x resolve texture — render to this, then blit to the swap chain
  private msaaTexture: GPUTexture | null = null;

  // Pipelines
  gridPipeline!: GPURenderPipeline;
  gridBindGroup!: GPUBindGroup;
  private gridUniformBuffer!: GPUBuffer;
  basicPipeline!: GPURenderPipeline;
  highlightPipeline!: GPURenderPipeline;
  actorPipeline!: GPURenderPipeline;
  actorDepthWritePipeline!: GPURenderPipeline;
  actorOverlayPipeline!: GPURenderPipeline;
  /** Selects between {@link actorPipeline} and {@link actorDepthWritePipeline}. */
  actorDepthWrite = false;
  private basicShaderModule!: GPUShaderModule;
  basicBindGroup!: GPUBindGroup;
  // Read by the extracted point-cloud helper module to build its pipeline.
  basicBindGroupLayout!: GPUBindGroupLayout;
  private basicUniformBuffer!: GPUBuffer;
  laneRibbonPipeline!: GPURenderPipeline;
  laneRibbonBindGroup!: GPUBindGroup;
  private laneRibbonUniformBuffer!: GPUBuffer;
  laneRibbonUniformData = new Float32Array(LANE_RIBBON_UNIFORM_FLOATS);

  private cameraController = new CameraController();
  private markerRenderer = new MarkerRenderer();
  private flyKeyboard = new FlyKeyboardController();
  private textureManager: TextureManager | null = null;
  private spriteRenderer: SpriteRenderer | null = null;

  // Road meshes
  private meshes: RenderableMesh[] = [];
  private mergedRoadVertexCount = 0;
  private mergedExtrasVertexCount = 0;
  // When non-null, the road layer is managed incrementally (one GPU buffer per
  // road) and `this.meshes` is a derived draw-list view owned by this registry.
  // When null, the merged single-buffer path (uploadRoadVertices) owns `this.meshes`.
  private roadRegistry: RoadMeshRegistry | null = null;
  // Junction fill meshes (rendered just above road surface with a depth-biased,
  // non-depth-writing pipeline so the translucent fill never z-fights the road
  // surface and never occludes lane lines / objects / signals drawn afterwards).
  private junctionMeshes: RenderableMesh[] = [];
  // Lane line meshes
  private laneLineMeshes: RenderableMesh[] = [];
  // Native-width lane marks widened in screen space (LANE_RIBBON_SHADER)
  private laneRibbonMeshes: RenderableMesh[] = [];
  // Bridge/tunnel overlay meshes (rendered above road surface)
  private overlayMeshes: RenderableMesh[] = [];

  // Case-actor plugin lanes: dynamic oriented bounding boxes (opponents / ego /
  // waypoint handles / triggers) and trajectory ribbons. Feature-agnostic
  // colored-triangle lanes; the case semantics live in the npc-actors plugin.
  private actorMeshes: RenderableMesh[] = [];
  // Manipulator (gizmo) boxes flagged `overlay`, drawn last with the depth test
  // disabled so nothing in the scene can bury them.
  private actorOverlayMeshes: RenderableMesh[] = [];
  private pathMeshes: RenderableMesh[] = [];

  // Callback for hover detection on spline control points
  private onControlPointHovered: ((ref: ControlPointRef | null) => void) | null = null;
  // Render-target (device pixel) size; the camera works in CSS px (`cssWidth`).
  private width = 0;
  private height = 0;
  private cssWidth = 0;
  private cssHeight = 0;
  private pixelRatio = 1;
  // Ratio the host asked for; `pixelRatio` is what is currently applied.
  private requestedPixelRatio = 1;
  private lineWidthScaleCallback: ((info: { gridSpacing: number; mpp: number }) => void) | null = null;
  private renderLoop: RenderLoop | null = null;
  // True while the host-facing camera facade started the render loop to drive
  // fly-mode movement (host embedding never calls start() itself). Guards
  // stop() so we only tear down a loop we own.
  private hostFlyLoopActive = false;
  // When false the host renders after camera gestures itself (one frame per display frame).
  private cameraInputRenders = true;
  // Bumped by every change that can alter the static layer (see rendererFrame's StaticLayerCache).
  private staticRevision = 0;
  private staticLayerCacheEnabled = false;
  private staticLayerCache: StaticLayerCache | null = null;
  private deviceLost = false;
  // Set to true by dispose(); guards against async init() completing after cleanup
  private disposed = false;
  private mouseControlsCleanup: (() => void) | null = null;

  // ── Render-on-demand ────────────────────────────────────────────────────────
  // The render loop only submits GPU work when the scene is dirty (camera moved,
  // mesh data uploaded, visibility toggled, or resize).  On a completely static
  // scene the GPU is idle, saving ~85 % of idle power consumption.
  private sceneDirty = true;
  /** Timestamp of last rendered frame (for fly mode delta-time calculation). */
  private lastFrameTime = 0;
  /** Smoothed frame-rate accumulator, updated once per drawn frame. */
  private frameStats: FrameStatsState = createFrameStatsState();
  /** Frame-timings overlay and the profiler that feeds it; read by the frame function as `perf`. */
  private readonly perf = new PerfOverlayController();
  /** The GPU memory the renderer has asked of its device, counted from the moment the device is taken (`null` for a test double). */
  private gpuMemory: GpuMemoryTally | null = null;
  /** What the frame-timings overlay asks about the scene's Gaussian splats. */
  private readonly splatCounts: SplatCountSource = {
    loaded: () => {
      const splats = this.splatRenderer;
      return { loaded: splats?.loadedCount ?? 0, total: splats?.uploadTotal ?? 0 };
    },
    drawn: () => this.splatRenderer?.readDrawnCount() ?? Promise.resolve(null),
    sortMs: () => this.splatRenderer?.sortMs ?? null,
  };

  // Visibility flags for grid/axis
  showGrid = true;
  showAxis = true;

  // Theme colors
  private clearColor: { r: number; g: number; b: number; a: number } = { r: 0.10, g: 0.10, b: 0.12, a: 1.0 };
  gridColor: [number, number, number] = [0.50, 0.50, 0.50];

  // Selection highlight mesh
  private highlightMeshes: RenderableMesh[] = [];

  // Road link (predecessor/successor) highlight mesh
  private linkHighlightMeshes: RenderableMesh[] = [];

  // Hover highlight mesh (shown when mouse hovers over a road/junction)
  private hoverMeshes: RenderableMesh[] = [];

  // Point cloud background mesh (rendered behind roads). Managed by the
  // extracted rendererPointCloud helper module; also read by rendererFrame.
  pointCloudMeshes: RenderableMesh[] = [];
  // Per-color-mode GPU buffers for the active point cloud, so switching the
  // colour mode re-binds a cached buffer instead of re-uploading (~tens of MB)
  // every time. `pointCloudMeshes` always aliases the active mode's array.
  pointCloudBuffersByMode = new Map<string, RenderableMesh[]>();
  activePointCloudMode: string | null = null;
  // Opponent (NPC) model point clouds — a SEPARATE buffer from the static road
  // cloud so per-frame opponent updates never re-upload the (large) road mesh.
  private actorPointCloudMeshes: RenderableMesh[] = [];
  pointCloudPipeline: GPURenderPipeline | null = null;

  // Ground surface triangle mesh (e.g. a logsim `road_mesh.glb`): an indexed,
  // vertex-colored mesh drawn as the scene floor. Kept separate from the merged
  // road meshes because it is indexed (drawn with drawIndexed) and owns its own
  // vertex + index buffers.
  private groundMesh: { vertexBuffer: GPUBuffer; indexBuffer: GPUBuffer; indexCount: number } | null = null;

  // Ego vehicle triangle mesh (`ego.glb`): an indexed, vertex-colored model
  // rebuilt per trajectory frame so the ego actor is drawn as an opaque solid
  // car instead of a translucent bounding box. Owns its own vertex + index
  // buffers and is drawn with the opaque basic pipeline.
  private egoMesh: { vertexBuffer: GPUBuffer; indexBuffer: GPUBuffer; indexCount: number } | null = null;

  // 3D Gaussian Splatting renderers. Two independent buffers/pipelines so the
  // large, static reconstructed scene is uploaded once while the small dynamic
  // actor cloud (NPC + ego vehicles) can be re-uploaded every frame without
  // re-uploading or re-sorting the scene:
  //   - `splatRenderer`      → static scene splats (`uploadGaussianSplats`)
  //   - `actorSplatRenderer` → dynamic NPC/ego splats (`uploadActorGaussianSplats`)
  // Each is lazily created on first upload so its (heavy) storage pipeline is
  // only built when that cloud is actually used.
  private splatRenderer: SplatRenderer | null = null;
  private actorSplatRenderer: SplatRenderer | null = null;
  private actorSplatInstancer: import('./gaussian/actorSplatInstancer').ActorSplatInstancer | null = null;

  // Desired merged actor-splat budget (0 = derive from the device limits),
  // remembered for the same lazy-creation reason as `splatGpuSortEnabled`.
  private actorSplatBudget = 0;

  // Host notification fired when an async splat sort lands (see onSplatOrderChanged).
  private splatOrderChangedCallback: (() => void) | null = null;

  // Desired per-frame GPU compute depth-sort state. Remembered here because the
  // splat renderers are created LAZILY on first upload — long after the host
  // calls setSplatGpuSort() (typically right after init, when both renderers are
  // still null). Applied to each renderer at its creation site AND to any live
  // renderers in setSplatGpuSort(), so the toggle is never silently dropped.
  private splatGpuSortEnabled = false;
  // Same lazy-creation reason: whether the GPU sort culls splats outside the frustum.
  private splatFrustumCullEnabled = true;
  // Same lazy-creation reason: the static scene's visible-splat budget while the camera moves (0 = off).
  private splatInteractiveBudget = 0;
  private splatInteractiveHold = false;
  private splatSettledBudget = 0;

  // Desired static-scene occluder-depth state, remembered for the same lazy
  // creation reason as `splatGpuSortEnabled`. Scene-only: the actor clouds must
  // not occlude each other or themselves.
  private splatOccluderDepthEnabled = false;
  private splatOccluderOptions: { alphaMin?: number; sigma?: number; depthBias?: number } = {};

  // When false, the static scene (point cloud + splats + ground mesh) is not
  // drawn, WITHOUT discarding its GPU buffers — so a host can hide/show the scene
  // or toggle 2D/3D with no re-decode/re-upload. Dynamic actors (NPC/ego) are
  // unaffected. Read by rendererFrame's draw pass.
  staticSceneVisible = true;

  // Narrower companion to `staticSceneVisible` covering ONLY the scene Gaussian
  // splats, so a host can show the ground mesh while hiding the splats (e.g. a 2D
  // top-down view wanting the road mesh but not the reconstructed cloud) without
  // discarding the splats' GPU buffers.
  sceneSplatsVisible = true;

  // Last uploaded vertex data (needed for zoomToFit re-trigger)
  private lastVertexData: Float32Array | null = null;

  // When true, the next uploadVertices call with non-empty data will fitToVertices.
  private pendingFitToVertices = false;

  // Pre-allocated uniform buffers (avoid per-frame GC)
  // 28 floats = 112 bytes: mat4x4(16) + vec3(3)+f32(1) + vec3(3)+f32(1) + f32 show_grid + f32 show_axis + 2 pad
  gridUniformData = new Float32Array(28);
  basicUniformData = new Float32Array(32);

  // Plugin viewport overlay renderers — called after main render pass
  overlayRenderers: Array<(ctx: { device?: GPUDevice; canvas?: HTMLCanvasElement }) => void> = [];
  overlayCanvas: HTMLCanvasElement | null = null;

  constructor() {
    this.cameraController.setScaleMetricsChangedCallback(({ mpp }) => {
      if (this.markerRenderer.knotCount === 0) return;
      this.markerRenderer.refreshSplineCurve(mpp);
      this.markerRenderer.refreshSplineMarkers(mpp, this.clearColor);
      this.markSceneDirty();
    });
  }

  /** Update the list of plugin overlay render functions (sorted by order). */
  setOverlayRenderers(
    renderers: Array<(ctx: { device?: GPUDevice; canvas?: HTMLCanvasElement }) => void>,
    canvas?: HTMLCanvasElement,
  ): void {
    this.overlayRenderers = renderers;
    if (canvas) this.overlayCanvas = canvas;
    this.markSceneDirty();
  }

  /**
   * Register hover callback for spline control points.
   */
  setControlPointCallbacks(callbacks: {
    onControlPointHovered?: ((ref: ControlPointRef | null) => void) | null;
  }): void {
    if ('onControlPointHovered' in callbacks) this.onControlPointHovered = callbacks.onControlPointHovered ?? null;
  }

  /**
   * Hit-test control points at the given screen pixel coordinates.
   * Returns the nearest control point within ~10px, or null.
   */
  pickControlPointAtScreen(screenX: number, screenY: number): ControlPointRef | null {
    if (this.markerRenderer.knotCount === 0) return null;
    const world = this.unprojectToGround(screenX, screenY);
    if (!world) return null;
    return this.markerRenderer.pickControlPoint(world.x, world.y, this.getMetersPerPixel());
  }

  /** Register a callback invoked on data load or camera change with grid info. */
  setScaleChangeCallback(cb: (info: { gridSpacing: number; mpp: number }) => void): void {
    this.cameraController.setScaleChangeCallback(cb);
  }

  /** Register a callback invoked whenever meters-per-pixel changes, dedicated to
   *  consumers deriving a screen-space-relative world size (e.g. minimum line width).
   *  `mpp` is per device pixel. */
  setLineWidthScaleCallback(cb: ((info: { gridSpacing: number; mpp: number }) => void) | null): void {
    this.lineWidthScaleCallback = cb;
    this.cameraController.setLineWidthScaleCallback(
      cb ? (info) => cb({ ...info, mpp: info.mpp / this.pixelRatio }) : null,
    );
  }

  /** Compute current meters-per-pixel (perspective approximation at target distance). */
  getMetersPerPixel(): number {
    return this.cameraController.getMetersPerPixel();
  }

  /** Meters per device pixel used to size thin line/stripe geometry (see CameraController). */
  getLineMetersPerPixel(): number {
    return this.cameraController.getLineMetersPerPixel() / this.pixelRatio;
  }

  /**
   * Device pixels per CSS pixel for the render targets (e.g. `devicePixelRatio`).
   * Screen-space APIs (pointer input, projection, `resize`) stay in CSS px.
   * Rendering stays at 1x while Gaussian splats are drawn (see
   * {@link effectivePixelRatio}).
   */
  setPixelRatio(ratio: number): void {
    if (!(ratio > 0) || !Number.isFinite(ratio)) return;
    this.requestedPixelRatio = ratio;
    this.applyPixelRatio(this.effectivePixelRatio());
  }

  /** Splat fill cost scales with pixel count and is already the bottleneck, so splats never upscale. */
  private effectivePixelRatio(): number {
    const sceneSplats =
      !!this.splatRenderer?.hasContent && this.staticSceneVisible && this.sceneSplatsVisible;
    const drawsSplats =
      sceneSplats || !!this.actorSplatRenderer?.hasContent || !!this.actorSplatInstancer?.hasContent;
    return drawsSplats ? 1 : this.requestedPixelRatio;
  }

  private applyPixelRatio(ratio: number): void {
    if (ratio === this.pixelRatio) return;
    this.pixelRatio = ratio;
    if (this.device && this.cssWidth > 0 && this.cssHeight > 0) {
      this.resize(this.cssWidth, this.cssHeight);
    }
    this.lineWidthScaleCallback?.({
      gridSpacing: this.cameraController.currentGridSpacing,
      mpp: this.getLineMetersPerPixel(),
    });
  }

  /** Device pixels per CSS pixel currently in use (differs from the requested ratio while splats draw). */
  getPixelRatio(): number {
    return this.pixelRatio;
  }

  /** Check if WebGPU is available. */
  static isSupported(): boolean {
    return 'gpu' in navigator;
  }

  /** Initialize the renderer on a canvas element. */
  async init(canvas: HTMLCanvasElement): Promise<boolean> {
    const t0 = performance.now();
    if (!ViewportRenderer.isSupported()) return false;

    // Try pre-warmed GPU first; fall back to fresh request
    const prewarmed = await takePrewarmedGPU();
    if (this.disposed) {
      // React StrictMode unmounted us — return the device to cache for next mount
      if (prewarmed) returnPrewarmedGPU(prewarmed);
      return false;
    }

    let device: GPUDevice;
    if (prewarmed) {
      device = prewarmed.device;
    } else {
      const adapter = await navigator.gpu.requestAdapter();
      if (this.disposed || !adapter) return false;
      device = await adapter.requestDevice({
        requiredLimits: buildRequiredLimits(adapter),
        requiredFeatures: buildRequiredFeatures(adapter),
      });
      if (this.disposed) {
        // Return fresh device to cache for next mount
        returnPrewarmedGPU({ adapter, device } as PrewarmedGPU);
        return false;
      }
    }
    const tDevice = performance.now();

    this.device = device;
    // Before anything is created on it, so the estimate of GPU memory misses nothing.
    this.gpuMemory = trackGpuMemory(device);
    this.device.lost.then((info) => {
      console.warn('[Renderer] WebGPU device lost:', info.message);
      this.deviceLost = true;
      this.perf.detach();
    });
    // Encoding/validation faults are async: they silently invalidate the command
    // encoder (blank frame) unless something reports them.
    this.device.addEventListener?.('uncapturederror', (event) => {
      console.error('[Renderer] WebGPU error:', (event as GPUUncapturedErrorEvent).error.message);
    });
    this.context = canvas.getContext('webgpu') as GPUCanvasContext;
    this.format = navigator.gpu.getPreferredCanvasFormat();

    this.context.configure({
      device: this.device,
      format: this.format,
      alphaMode: 'premultiplied',
      // COPY_DST: the static layer cache is copied into the swap-chain texture.
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
    });

    this.width = canvas.width;
    this.height = canvas.height;
    this.cssWidth = canvas.width / this.pixelRatio;
    this.cssHeight = canvas.height / this.pixelRatio;
    this.cameraController.setViewportSize(this.cssWidth, this.cssHeight);
    this.markerRenderer.setDevice(this.device);

    const tConfigure = performance.now();
    this.depthTexture = createDepthTexture(this.device, this.width, this.height);
    const tDepth = performance.now();
    this.msaaTexture = MSAA_SAMPLE_COUNT > 1
      ? createMsaaTexture(this.device, this.format, this.width, this.height)
      : null;
    const tMsaa = performance.now();
    this.createGridPipeline();
    const tGrid = performance.now();
    this.createBasicPipeline();
    const tBasic = performance.now();
    this.initSpriteRenderer();
    this.setupMouseControls(canvas);
    // A switch turned on before init takes effect now that there is a device to measure.
    this.perf.attach(this.device, canvas, { splats: this.splatCounts, memory: this.gpuMemory ?? undefined });
    const tDone = performance.now();

    console.info(
      `[Renderer:perf] init total=${(tDone - t0).toFixed(1)}ms (${prewarmed ? 'prewarmed' : 'cold'}) | ` +
      `device=${(tDevice - t0).toFixed(1)} configure=${(tConfigure - tDevice).toFixed(1)} ` +
      `depth=${(tDepth - tConfigure).toFixed(1)} msaa=${(tMsaa - tDepth).toFixed(1)} ` +
      `gridPipeline=${(tGrid - tMsaa).toFixed(1)} basicPipeline=${(tBasic - tGrid).toFixed(1)} ` +
      `mouseControls=${(tDone - tBasic).toFixed(1)}`,
    );

    return true;
  }

  /** Upload road vertex data (7 floats per vertex: x,y,z,r,g,b,a). */

  uploadRoadVertices(
    vertexData: Float32Array,
    options?: {
      preserveLastVertexDataOnEmpty?: boolean;
      roadVertexCount?: number;
      extrasVertexCount?: number;
    },
  ): void {
    const preserveLastVertexDataOnEmpty = options?.preserveLastVertexDataOnEmpty === true;

    // Leaving incremental mode: the registry owns the road buffers, so dispose
    // them here and let the merged path rebuild `this.meshes` from scratch.
    if (this.roadRegistry) {
      disposeRoadMeshRegistry(this.roadRegistry);
      this.roadRegistry = null;
      this.meshes = [];
    }

    if (vertexData.length === 0) {
      if (this.meshes.length > 0) this.markSceneDirty();
      for (const m of this.meshes) { m.vertexBuffer.destroy(); }
      this.meshes = [];
      this.mergedRoadVertexCount = options?.roadVertexCount ?? 0;
      this.mergedExtrasVertexCount = options?.extrasVertexCount ?? 0;
      if (preserveLastVertexDataOnEmpty) {
        // Keep last non-empty geometry so switching wire/sketch -> solid does not
        // trigger an unintended auto-fit reset.
        if (!this.lastVertexData || this.lastVertexData.length === 0) {
          this.lastVertexData = vertexData;
        }
      } else {
        this.lastVertexData = vertexData;
        // Cancel any pending auto-fit: loading an empty project arms
        // pendingFitToVertices via resetCamera(), but with no content there is
        // nothing to fit. Clearing it here prevents the stale fit intent from
        // leaking onto the first road the user later draws (which would snap the
        // camera back to a default/fit position). Opening a file that already
        // contains roads still fits, because its non-empty upload consumes the
        // flag before any empty upload occurs.
        this.pendingFitToVertices = false;
      }
      return;
    }

    uploadMeshData(this.device, this.meshes, vertexData);
  const totalVertexCount = vertexData.length / 7;
  this.mergedRoadVertexCount = options?.roadVertexCount ?? totalVertexCount;
  this.mergedExtrasVertexCount = options?.extrasVertexCount ?? 0;
    this.markSceneDirty();

    // Store for later zoomToFit calls
    this.lastVertexData = vertexData;

    // Auto-fit camera only when explicitly requested (e.g. file open, reset camera)
    if (this.pendingFitToVertices) {
      this.pendingFitToVertices = false;
      this.fitToVertices(vertexData);
    }
  }

  /**
   * Incrementally upload road-surface geometry, rebuilding only changed roads.
   *
   * Each road owns a dedicated GPU buffer; unchanged roads keep their buffer
   * untouched (no re-upload, no re-tessellation). Signals + objects are merged
   * into the `extras` buffer drawn after the roads. Switches the road layer into
   * incremental mode; `uploadRoadVertices` switches it back to the merged path.
   */
  uploadRoadVerticesIncremental(update: RoadMeshIncrementalUpdate): void {
    if (!this.roadRegistry) {
      // Entering incremental mode: discard the merged single buffer (if any).
      disposeMeshes(this.meshes);
      this.roadRegistry = createRoadMeshRegistry();
      this.mergedRoadVertexCount = 0;
      this.mergedExtrasVertexCount = 0;
    }
    this.meshes = applyRoadMeshUpdate(this.device, this.roadRegistry, update);
    this.markSceneDirty();

    // Auto-fit on file open: combine the freshly-built segments for the bounds.
    if (this.pendingFitToVertices && this.meshes.length > 0) {
      this.pendingFitToVertices = false;
      const combined = combineRegistryVertices(this.roadRegistry);
      this.lastVertexData = combined;
      this.fitToVertices(combined);
    }
  }

  /** Upload selection highlight vertex data (7 floats per vertex: x,y,z,r,g,b,a). */
  uploadHighlightVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      this.clearHighlight();
      return;
    }
    uploadMeshData(this.device, this.highlightMeshes, vertexData);
    this.markSceneDirty();
  }

  /** Clear the selection highlight mesh. */
  clearHighlight(): void {
    if (this.highlightMeshes.length === 0) return;
    for (const m of this.highlightMeshes) {
      m.vertexBuffer.destroy();
    }
    this.highlightMeshes = [];
    this.markSceneDirty();
  }

  /** Upload road link (predecessor/successor) highlight vertex data. */
  uploadLinkHighlightVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      this.clearLinkHighlight();
      return;
    }
    uploadMeshData(this.device, this.linkHighlightMeshes, vertexData);
    this.markSceneDirty();
  }

  /** Clear the road link highlight mesh. */
  clearLinkHighlight(): void {
    if (this.linkHighlightMeshes.length === 0) return;
    for (const m of this.linkHighlightMeshes) {
      m.vertexBuffer.destroy();
    }
    this.linkHighlightMeshes = [];
    this.markSceneDirty();
  }

  /** Upload hover highlight vertex data (7 floats per vertex: x,y,z,r,g,b,a). */
  uploadHoverVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      this.clearHover();
      return;
    }
    uploadMeshData(this.device, this.hoverMeshes, vertexData);
    this.markSceneDirty();
  }

  /** Clear the hover highlight mesh. */
  clearHover(): void {
    if (this.hoverMeshes.length === 0) return;
    for (const m of this.hoverMeshes) {
      m.vertexBuffer.destroy();
    }
    this.hoverMeshes = [];
    this.markSceneDirty();
  }

  /** Set visibility of the grid. */
  setShowGrid(show: boolean): void {
    this.showGrid = show;
    this.markSceneDirty();
    this.cameraController.markDirty();
  }

  /** Set visibility of the axis indicator. */
  setShowAxis(show: boolean): void {
    this.showAxis = show;
    this.markSceneDirty();
    this.cameraController.markDirty();
  }

  /** Trigger redraw when the viewport view mode changes. */
  /** Reset camera to default position/zoom. */
  resetCamera(dimension?: '3d' | '2d'): void {
    this.cameraController.resetCamera(dimension);
    this.pendingFitToVertices = true;
  }

  setViewMode(_mode: 'solid' | 'wire' | 'sketch'): void {
    this.markSceneDirty();
    this.cameraController.markDirty();
  }

  /**
   * Whether the road layer is currently driven by the incremental per-road
   * registry. The single source of truth for incremental mode lives here, so
   * callers must consult this (not their own flag) to decide whether a full
   * rebuild is required — any out-of-band merged `uploadRoadVertices` call
   * disposes the registry, and the next incremental upload must repopulate
   * every road rather than only the changed ones.
   */
  hasRoadRegistry(): boolean {
    return this.roadRegistry !== null;
  }

  /**
   * Total number of road-surface GPU buffers currently uploaded. Covers both
   * the merged path and the incremental per-road registry (whose draw list is
   * mirrored into `this.meshes`). Exposed for E2E verification that the road
   * layer renders on the first solid frame without a wire→solid toggle.
   */
  getRoadMeshCount(): number {
    return this.meshes.length;
  }

  /** Detailed road-surface upload state for debugging solid-surface rendering.
   *  In merged mode `meshCount === 1` is expected even for hundreds of roads;
   *  use `totalVertexCount` / `mergedVertexCount` to tell whether surfaces were
   *  actually uploaded. In registry mode, `registryRoadCount` excludes extras.
   */
  getRoadSurfaceDebugState(): RoadSurfaceDebugState {
    const lastVertexDataLength = this.lastVertexData?.length ?? 0;
    if (!this.roadRegistry) {
      const mergedVertexCount = this.meshes.reduce((total, mesh) => total + mesh.vertexCount, 0);
      return {
        mode: 'merged',
        hasRoadRegistry: false,
        meshCount: this.meshes.length,
        mergedVertexCount,
        mergedRoadVertexCount: this.mergedRoadVertexCount,
        mergedExtrasVertexCount: this.mergedExtrasVertexCount,
        registryRoadCount: 0,
        registryRoadVertexCount: 0,
        registryExtrasVertexCount: 0,
        totalVertexCount: mergedVertexCount,
        lastVertexDataLength,
      };
    }

    const registryStats = getRoadMeshRegistryStats(this.roadRegistry);
    return {
      mode: 'registry',
      hasRoadRegistry: true,
      meshCount: this.meshes.length,
      mergedVertexCount: 0,
      mergedRoadVertexCount: 0,
      mergedExtrasVertexCount: 0,
      registryRoadCount: registryStats.roadCount,
      registryRoadVertexCount: registryStats.roadVertexCount,
      registryExtrasVertexCount: registryStats.extrasVertexCount,
      totalVertexCount: registryStats.totalVertexCount,
      lastVertexDataLength,
    };
  }

  /** Set the WebGPU clear (background) color. Pass `a = 0` for a transparent
   *  background (the canvas is configured with premultiplied alpha). */
  setClearColor(r: number, g: number, b: number, a = 1.0): void {
    this.clearColor = { r, g, b, a };
    this.markSceneDirty();
    if (this.markerRenderer.knotCount > 0) {
      this.markerRenderer.refreshSplineMarkers(this.getMetersPerPixel(), this.clearColor);
    }
  }

  /** Set the grid line color. */
  setGridColor(r: number, g: number, b: number): void {
    this.gridColor = [r, g, b];
    this.markSceneDirty();
    this.cameraController.markDirty();
  }

  /** Switch between 3D perspective and 2D top-down view. */
  setDimension(dimension: '3d' | '2d'): void {
    this.cameraController.setDimension(dimension);
  }

  /** Unproject a screen pixel to world-space coordinates on the Z=0 ground plane. */
  unprojectToGround(screenX: number, screenY: number): { x: number; y: number } | null {
    return this.cameraController.unprojectToGround(screenX, screenY);
  }

  /** Unproject a screen pixel to world-space XY on the horizontal plane at z = worldZ. */
  unprojectToPlane(screenX: number, screenY: number, worldZ: number): { x: number; y: number } | null {
    return this.cameraController.unprojectToPlane(screenX, screenY, worldZ);
  }

  /** Project a world-space point to canvas pixel coordinates. Returns null if off-screen. */
  projectWorldToScreen(wx: number, wy: number, wz = 0): { x: number; y: number } | null {
    return this.cameraController.projectWorldToScreen(wx, wy, wz);
  }

  /** World-space ground point (Z=0) under the viewport center. Null if unavailable. */
  getGroundCenter(): { x: number; y: number } | null {
    return this.cameraController.unprojectToGround(this.cssWidth / 2, this.cssHeight / 2);
  }

  /** Frame the 3D camera to fit a planar bounds (world meters). */
  frameScene3D(minX: number, minY: number, maxX: number, maxY: number): void {
    this.cameraController.frameBounds3D(minX, minY, maxX, maxY);
    this.markSceneDirty();
    this.renderFrame();
  }

  /** Recenter the 3D camera on a ground point, preserving zoom/orientation. */
  centerCamera3D(x: number, y: number): void {
    this.cameraController.centerOnGround(x, y);
    this.markSceneDirty();
  }

  /** Position the camera in a chase-cam view behind a moving entity. */
  setChaseCam3D(
    x: number,
    y: number,
    z: number,
    yaw: number,
    behindDist?: number,
    height?: number,
    lookAheadDist?: number,
  ): void {
    this.cameraController.setChaseCam(x, y, z, yaw, behindDist, height, lookAheadDist);
    this.markSceneDirty();
  }

  /** Position the camera in a first-person / front-facing view from an entity. */
  setFrontCam3D(x: number, y: number, z: number, yaw: number): void {
    this.cameraController.setFrontCam(x, y, z, yaw);
    this.markSceneDirty();
  }

  /** Give or release exclusive camera navigation ownership to chase mode. */
  setChaseCameraActive(active: boolean): void {
    this.cameraController.setChaseCameraActive(active);
  }

  // ── Case-actor plugin: dynamic box + trajectory lanes ─────────────────────

  /** Upload actor bounding-box triangle vertices (7 floats/vertex). Empty clears. */
  uploadActorVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      if (this.actorMeshes.length === 0) return;
      for (const m of this.actorMeshes) { m.vertexBuffer.destroy(); }
      this.actorMeshes = [];
      this.markDynamicDirty();
      return;
    }
    uploadMeshData(this.device, this.actorMeshes, vertexData);
    this.markDynamicDirty();
  }

  /** Upload manipulator overlay triangle vertices (7 floats/vertex). Empty clears. */
  uploadActorOverlayVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      if (this.actorOverlayMeshes.length === 0) return;
      for (const m of this.actorOverlayMeshes) { m.vertexBuffer.destroy(); }
      this.actorOverlayMeshes = [];
      this.markDynamicDirty();
      return;
    }
    uploadMeshData(this.device, this.actorOverlayMeshes, vertexData);
    this.markDynamicDirty();
  }

  /** Upload trajectory ribbon triangle vertices (7 floats/vertex). Empty clears. */
  uploadPathVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      if (this.pathMeshes.length === 0) return;
      for (const m of this.pathMeshes) { m.vertexBuffer.destroy(); }
      this.pathMeshes = [];
      this.markDynamicDirty();
      return;
    }
    uploadMeshData(this.device, this.pathMeshes, vertexData);
    this.markDynamicDirty();
  }

  // ── Case-actor plugin: camera gesture passthrough ─────────────────────────
  //
  // The embedding host (rnk-next) is the sole pointer-input owner in 3D so it
  // can arbitrate pick-vs-navigate. These forward navigation gestures to the
  // proven CameraController drag/zoom handling.

  /** Begin a camera drag (orbit/pan/fly per button+modifiers). Returns true if started. */
  cameraBeginDrag(
    button: number,
    event: { clientX: number; clientY: number; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean },
  ): boolean {
    const started = this.cameraController.beginPointerDrag(button, {
      clientX: event.clientX,
      clientY: event.clientY,
      ctrlKey: !!event.ctrlKey,
      shiftKey: !!event.shiftKey,
      altKey: !!event.altKey,
    });
    // The host (rnk-next) owns pointer input, so the canvas-level
    // rendererInputHandler never sees this gesture. Mirror its fly-mode setup
    // here: attach the WASD/QE/Shift keyboard and ensure a render loop runs so
    // flyMove is processed every frame (the host embedding never calls start()).
    if (started && this.cameraController.isFlyMode) {
      this.flyKeyboard.attach(() => this.renderLoop?.wakeUp());
      if (!this.renderLoop) {
        this.hostFlyLoopActive = true;
        this.start();
      } else {
        this.renderLoop.wakeUp();
      }
    }
    return started;
  }

  /**
   * Whether {@link cameraUpdateDrag} / {@link cameraWheel} draw a frame themselves
   * (default). A host that already renders once per display frame turns this off
   * so a gesture does not draw the whole scene a second time in the same frame.
   */
  setCameraInputRendersFrame(enabled: boolean): void {
    this.cameraInputRenders = enabled;
  }

  /**
   * Reuse the last frame's static layer (roads, static scene, scene splats) while
   * the camera and that content are unchanged, redrawing only the actors, paths
   * and gizmos on top. Turns a huge splat scene into a copy for gizmo drags,
   * selection changes and playback under a still camera. Default off.
   */
  setStaticLayerCache(enabled: boolean): void {
    if (this.staticLayerCacheEnabled === enabled) return;
    this.staticLayerCacheEnabled = enabled;
    if (!enabled) this.staticLayerCache = disposeStaticLayerCache(this.staticLayerCache);
    this.markSceneDirty();
  }

  /** Update the active camera drag with the current pointer position. */
  cameraUpdateDrag(event: { clientX: number; clientY: number; buttons: number }): void {
    const canvas = this.context?.canvas as HTMLCanvasElement | undefined;
    if (!canvas) return;
    this.cameraController.updatePointerDrag(canvas, event as unknown as MouseEvent);
    if (this.cameraInputRenders) this.renderFrame();
    else this.markSceneDirty();
  }

  /** End the active camera drag. */
  cameraEndDrag(): void {
    // Capture fly state before endPointerDrag(), which exits fly mode.
    const wasFly = this.cameraController.isFlyMode;
    this.cameraController.endPointerDrag();
    if (wasFly) {
      this.flyKeyboard.detach();
      // Tear down the render loop we started for fly movement, returning the
      // host to its on-demand render() model.
      if (this.hostFlyLoopActive) {
        this.hostFlyLoopActive = false;
        this.stop();
      }
      // exitFlyMode() recomputes the orbit target and clip planes; flush one
      // frame so that state is drawn (the host renders on demand and won't
      // redraw until its next store change).
      this.renderFrame();
    }
  }

  /** Zoom the camera by a wheel delta (positive deltaY = zoom out). */
  cameraWheel(deltaY: number): void {
    this.cameraController.handleWheel(deltaY);
    if (this.cameraInputRenders) this.renderFrame();
    else this.markSceneDirty();
  }

  /** WASD/QE roam the camera along its current view basis (see
   *  {@link CameraController.roamMove}). */
  roamMove(forward: number, right: number, up: number, dt: number, sprint = false): void {
    this.cameraController.roamMove(forward, right, up, dt, sprint);
    this.markSceneDirty();
  }

  /** Orbit pivot in the render frame plus world units per pixel at that depth:
   *  `[x, y, z, worldPerPixel]`. */
  getOrbitPivot(): [number, number, number, number] {
    return this.cameraController.getOrbitPivot();
  }

  /** Camera position in the render frame plus world units per pixel per meter
   *  of depth: `[x, y, z, unitsPerPixelPerMeter]`. */
  getCameraPose(): [number, number, number, number] {
    return this.cameraController.getCameraPose();
  }

  /** True once the viewport is in 3D and the 2D<->3D transition has stopped
   *  driving the camera, so aiming it will stick. */
  is3DCameraReady(): boolean {
    return this.cameraController.dimension === '3d' && !this.cameraController.isDimensionAnimating;
  }

  /** Right-button drag behaviour in 3D: Unreal-style fly, or centre orbit. */
  setRightDragAction(action: 'fly' | 'orbit'): void {
    this.cameraController.setRightDragAction(action);
  }

  /**
   * Make translucent actor geometry write depth.
   *
   * Off (default) gives the classic see-through bounding box: every face blends
   * in a stable order. On, a box's own near faces reject the edge bars on its
   * far side, so the wireframe reads as a solid volume instead of showing all
   * 12 edges at once.
   */
  setActorDepthWrite(enabled: boolean): void {
    if (this.actorDepthWrite === enabled) return;
    this.actorDepthWrite = enabled;
    this.markDynamicDirty();
  }


  /** Upload junction fill vertex data (7 floats per vertex: x,y,z,r,g,b,a).
   * Drawn as its own layer with the depth-biased highlight pipeline so the
   * translucent fill sits above the road surface without z-fighting. */
  uploadJunctionVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      if (this.junctionMeshes.length === 0) return;
      for (const m of this.junctionMeshes) { m.vertexBuffer.destroy(); }
      this.junctionMeshes = [];
      this.markSceneDirty();
      return;
    }
    uploadMeshData(this.device, this.junctionMeshes, vertexData);
    this.markSceneDirty();
  }

  /** Upload bridge/tunnel overlay vertex data (7 floats per vertex: x,y,z,r,g,b,a). */
  uploadOverlayVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      if (this.overlayMeshes.length === 0) return;
      for (const m of this.overlayMeshes) { m.vertexBuffer.destroy(); }
      this.overlayMeshes = [];
      this.markSceneDirty();
      return;
    }
    uploadMeshData(this.device, this.overlayMeshes, vertexData);
    this.markSceneDirty();
  }

  /** Upload point cloud vertex data (7 floats per vertex: x,y,z,r,g,b,a). Rendered as point-list.
   *  Passing empty data clears the active cloud AND every cached per-color-mode buffer. */
  uploadPointCloudVertices(vertexData: Float32Array): void {
    pcUploadPointCloudVertices(this as unknown as RendererPointCloudInternals, vertexData);
  }

  /** Dispose every cached per-color-mode point-cloud buffer and clear the active selection. */
  private clearPointCloudModeBuffers(): void {
    pcClearPointCloudModeBuffers(this as unknown as RendererPointCloudInternals);
  }

  /** Whether a GPU buffer for `mode` is already uploaded for the current cloud. */
  hasPointCloudColorMode(mode: string): boolean {
    return pcHasPointCloudColorMode(this as unknown as RendererPointCloudInternals, mode);
  }

  /** Re-bind the cached buffer for `mode` as the drawn cloud (no upload). Returns
   *  false if that mode has not been uploaded yet. */
  showPointCloudColorMode(mode: string): boolean {
    return pcShowPointCloudColorMode(this as unknown as RendererPointCloudInternals, mode);
  }

  /** Upload point-cloud vertices into the cache slot for `mode` and make it the
   *  drawn cloud. Subsequent switches to this mode re-bind it for free. */
  uploadPointCloudVerticesForMode(mode: string, vertexData: Float32Array): void {
    pcUploadPointCloudVerticesForMode(
      this as unknown as RendererPointCloudInternals,
      mode,
      vertexData,
    );
  }

  /**
   * Upload opponent (NPC) model point-cloud vertex data (7 floats per vertex:
   * x,y,z,r,g,b,a) into a SEPARATE buffer from the road cloud, so per-frame
   * opponent updates never re-upload the (large) static road mesh. Rendered as
   * point-list with the shared point-cloud pipeline.
   */
  uploadActorPointCloudVertices(vertexData: Float32Array): void {
    pcUploadActorPointCloudVertices(this as unknown as RendererPointCloudInternals, vertexData);
  }

  /**
   * Upload an indexed, vertex-colored ground surface mesh (7 floats per vertex:
   * x,y,z,r,g,b,a + a 32-bit index buffer), e.g. a logsim `road_mesh.glb`.
   * Rendered as an opaque triangle surface with the shared basic pipeline.
   * Passing empty data clears the current ground mesh.
   */
  uploadGroundMeshIndexed(vertexData: Float32Array, indices: Uint32Array): void {
    imUploadGroundMeshIndexed(this as unknown as RendererIndexedMeshInternals, vertexData, indices);
  }

  /** Remove the uploaded ground surface mesh. */
  clearGroundMesh(): void {
    imClearGroundMesh(this as unknown as RendererIndexedMeshInternals);
  }

  /**
   * Upload an indexed, vertex-colored ego vehicle mesh (7 floats per vertex:
   * x,y,z,r,g,b,a + a 32-bit index buffer), e.g. a transformed `ego.glb`.
   * Rendered as an opaque triangle model with the shared basic pipeline so the
   * ego actor is visually distinct from the translucent opponent boxes.
   * Passing empty data clears the current ego mesh.
   */
  uploadEgoMeshIndexed(vertexData: Float32Array, indices: Uint32Array): void {
    imUploadEgoMeshIndexed(this as unknown as RendererIndexedMeshInternals, vertexData, indices);
  }

  /** Remove the uploaded ego vehicle mesh. */
  clearEgoMesh(): void {
    imClearEgoMesh(this as unknown as RendererIndexedMeshInternals);
  }

  uploadGaussianSplats(
    splatData: Uint32Array,
    shDegree: number,
    layoutVersion: number,
    sampleMode?: SplatSampleMode,
    quality?: number,
    renderMode?: SplatRenderMode,
    sourceCount?: number,
  ): SplatUploadStatus {
    if (splatData.length === 0) {
      this.splatRenderer?.clear();
      this.markSceneDirty();
      return {
        outcome: 'empty',
        sourceCount: sourceCount ?? 0,
        uploadedCount: 0,
        requestedShDegree: shDegree,
        effectiveShDegree: shDegree,
        renderMode: renderMode ?? 'full',
        resourceMode: 'none',
        fallbackReason: null,
      };
    }
    const renderer = this.ensureSceneSplatRenderer();
    const uploadStatus = renderer.upload(
      splatData,
      shDegree,
      layoutVersion,
      sampleMode,
      quality,
      renderMode,
      sourceCount,
    );
    renderer.invalidateSort();
    this.markSceneDirty();
    return uploadStatus;
  }

  /** Create the scene splat renderer on first use, applying remembered settings. */
  private ensureSceneSplatRenderer(): SplatRenderer {
    if (!this.splatRenderer) {
      this.splatRenderer = createSplatRenderer(this.device, this.format, MSAA_SAMPLE_COUNT, () =>
        this.notifySplatOrderChanged(),
      );
      this.splatRenderer.setGpuSort(this.splatGpuSortEnabled);
      this.splatRenderer.setFrustumCull(this.splatFrustumCullEnabled);
      this.splatRenderer.setInteractiveBudget(this.splatInteractiveBudget);
      this.splatRenderer.setInteractiveHold(this.splatInteractiveHold);
      this.splatRenderer.setSettledBudget(this.splatSettledBudget);
      this.splatRenderer.setOccluderDepth(
        this.splatOccluderDepthEnabled,
        this.splatOccluderOptions,
      );
    }
    return this.splatRenderer;
  }

  /**
   * Begin a chunked, full-fidelity upload of the scene Gaussian cloud. Returns a
   * `failed` status (and allocates nothing) when the device cannot hold it.
   * Follow with {@link appendGaussianSplats} per chunk, then
   * {@link endGaussianSplatUpload}.
   */
  beginGaussianSplatUpload(
    totalCount: number,
    shDegree: number,
    layoutVersion: number,
    sourceCount?: number,
    splatModel?: string,
    progressive?: boolean,
  ): SplatUploadStatus {
    const status = this.ensureSceneSplatRenderer().beginUpload(
      totalCount,
      shDegree,
      layoutVersion,
      sourceCount,
      splatModel,
      progressive,
    );
    this.markSceneDirty();
    return status;
  }

  /** Whether the chunked Gaussian upload in progress is drawn before it finishes. */
  isGaussianUploadProgressive(): boolean {
    return this.splatRenderer?.progressiveUpload ?? false;
  }

  /** Smoothed GPU time of the scene splat depth sort in ms (needs timestamp queries), else `null`. */
  getSplatSortMs(): number | null {
    return this.splatRenderer?.sortMs ?? null;
  }

  /**
   * Allocate a fixed-capacity store of splat slots for LOD streaming and make
   * the scene drawable (GPU depth sort required). Fill slots with
   * {@link writeGaussianResident}; `bounds` is the whole scene's AABB.
   */
  beginGaussianResidentStore(
    capacity: number,
    shDegree: number,
    layoutVersion: number,
    bounds: SplatUploadBounds,
    splatModel?: string,
  ): SplatUploadStatus {
    const status = this.ensureSceneSplatRenderer().beginResidentStore(
      capacity,
      shDegree,
      layoutVersion,
      bounds,
      splatModel,
    );
    this.markSceneDirty();
    return status;
  }

  /** Largest resident store (splat slots) this device can hold for `shDegree`; 0 when unsupported. */
  gaussianResidentCapacityLimit(shDegree: number): number {
    return this.ensureSceneSplatRenderer().residentCapacityLimit(shDegree);
  }

  /** Write prepared splats into slots `[first, first + count)` of the resident store. */
  writeGaussianResident(prepared: PreparedSplatChunk, first: number): void {
    this.splatRenderer?.writeResident(prepared, first);
    this.staticRevision++;
  }

  /** Empty slots `[first, first + count)` of the resident store. */
  releaseGaussianResident(first: number, count: number): void {
    this.splatRenderer?.releaseResident(first, count);
    this.staticRevision++;
  }

  /** Report how many splats the resident store currently holds. */
  setGaussianResidentCount(count: number): void {
    this.splatRenderer?.setResidentCount(count);
    this.staticRevision++;
  }

  /** Append a chunk of layout-v2 records; `false` once the upload has failed. */
  appendGaussianSplats(chunk: Uint32Array, prepared?: PreparedSplatChunk, bounds?: SplatUploadBounds): boolean {
    return this.splatRenderer?.appendUpload(chunk, prepared, bounds) ?? false;
  }

  /** Resolves once the GPU has drained the work queued so far, so a large allocation does not stall a later write. */
  whenGaussianGpuIdle(): Promise<void> {
    return this.splatRenderer?.whenGpuIdle() ?? Promise.resolve();
  }

  /** Compile the scene splat GPU sort pipelines in the background ahead of the first sorted frame. */
  warmSplatGpuSort(): Promise<void> {
    return this.ensureSceneSplatRenderer().warmGpuSort();
  }

  /** Finish the chunked upload (`bounds` in the cloud's local frame). */
  endGaussianSplatUpload(bounds: SplatUploadBounds): SplatUploadStatus {
    const renderer = this.ensureSceneSplatRenderer();
    const status = renderer.endUpload(bounds);
    renderer.invalidateSort();
    this.markSceneDirty();
    return status;
  }

  /** Cancel an in-progress chunked upload. */
  abortGaussianSplatUpload(): void {
    this.splatRenderer?.abortUpload();
    this.markSceneDirty();
  }

  /** Structured status of the latest Gaussian upload, if initialized. */
  getGaussianSplatUploadStatus(): Readonly<SplatUploadStatus> | null {
    return this.splatRenderer?.uploadStatus ?? null;
  }

  /** Remove the current Gaussian splat cloud. */
  clearGaussianSplats(): void {
    if (!this.splatRenderer) return;
    this.splatRenderer.clear();
    this.markSceneDirty();
  }

  /**
   * Fully tear down the scene Gaussian splat renderer (GPU resources, uniform
   * buffer, pipeline handle, and the depth-sort Web Worker), so the next
   * {@link uploadGaussianSplats} recreates a pristine instance.
   *
   * Unlike {@link clearGaussianSplats} (which keeps the renderer and its sort
   * worker alive between clouds), this makes a reload start from the exact same
   * state as the first-ever load — avoiding stale sort/worker state that caused
   * a reloaded cloud to render incorrectly and stutter.
   */
  disposeGaussianSplats(): void {
    if (!this.splatRenderer) return;
    this.splatRenderer.dispose();
    this.splatRenderer = null;
    this.markSceneDirty();
  }

  /**
   * Upload the dynamic actor (NPC + ego) Gaussian splat cloud into a buffer
   * separate from the static scene cloud, so per-frame actor updates never
   * re-upload or re-sort the (large) scene splats. Same packed layout as
   * {@link uploadGaussianSplats}.
   */
  uploadActorGaussianSplats(
    splatData: Uint32Array,
    shDegree: number,
    layoutVersion: number,
    sampleMode?: SplatSampleMode,
    quality?: number,
    renderMode?: SplatRenderMode,
    sourceCount?: number,
  ): SplatUploadStatus {
    if (splatData.length === 0) {
      this.actorSplatRenderer?.clear();
      this.markDynamicDirty();
      return {
        outcome: 'empty',
        sourceCount: sourceCount ?? 0,
        uploadedCount: 0,
        requestedShDegree: shDegree,
        effectiveShDegree: shDegree,
        renderMode: renderMode ?? 'full',
        resourceMode: 'none',
        fallbackReason: null,
      };
    }
    if (!this.actorSplatRenderer) {
      this.actorSplatRenderer = createSplatRenderer(this.device, this.format, MSAA_SAMPLE_COUNT, () =>
        this.notifyActorSplatOrderChanged(),
      );
      this.actorSplatRenderer.setGpuSort(this.splatGpuSortEnabled);
      this.actorSplatRenderer.setFrustumCull(this.splatFrustumCullEnabled);
    }
    const uploadStatus = this.actorSplatRenderer.upload(
      splatData,
      shDegree,
      layoutVersion,
      sampleMode,
      quality,
      renderMode,
      sourceCount,
    );
    this.actorSplatRenderer.invalidateSort();
    this.markDynamicDirty();
    return uploadStatus;
  }

  /** Remove the current actor (NPC + ego) Gaussian splat cloud. */
  clearActorGaussianSplats(): void {
    if (!this.actorSplatRenderer) return;
    this.actorSplatRenderer.clear();
    this.markDynamicDirty();
  }

  // ── Instanced actor splat API (GPU-persistent per-model buffers) ────────

  /**
   * Upload a model's packed splat data (full SH) to a persistent GPU buffer.
   * No-op if the same URL was already uploaded.  Must be called before the
   * URL appears in any {@link updateActorSplatInstances} call.
   */
  uploadActorModel(url: string, data: Uint32Array, degree = 0): void {
    if (!this.device) return;
    if (!this.actorSplatInstancer) {
      this.actorSplatInstancer = new ActorSplatInstancer(
        this.device,
        this.format,
        () => this.notifyActorSplatOrderChanged(),
      );
      // Lazy creation: re-apply the desired budget (see setActorSplatBudget).
      this.actorSplatInstancer.setSplatBudget(this.actorSplatBudget);
    }
    this.actorSplatInstancer.uploadModel(url, data, degree);
  }

  /**
   * Per-frame instanced actor update.  Only writes M×32 bytes to the GPU plus
   * an O(N×3) world-position computation that runs off-thread in the sort
   * worker.
   */
  updateActorSplatInstances(instances: readonly ActorInstance[]): void {
    if (!this.device || !this.actorSplatInstancer) return;
    this.actorSplatInstancer.updateInstances(instances);
    this.markDynamicDirty();
  }

  /** Release all instanced actor GPU buffers. */
  clearActorSplatInstances(): void {
    this.actorSplatInstancer?.dispose();
    this.actorSplatInstancer = null;
    this.markDynamicDirty();
  }

  /**
   * Budget the merged actor (NPC/ego) splat total; beyond it every instance is
   * thinned proportionally. `0` (the default) lets the instancer derive a budget
   * from the device's WebGPU buffer limits, so opponents keep their source
   * resolution whenever the hardware can hold the merged cloud.
   */
  setActorSplatBudget(maxTotal: number): void {
    // Persist so an instancer created LATER (lazy, on first model upload) still
    // picks up the desired budget at its creation site.
    this.actorSplatBudget = maxTotal;
    this.actorSplatInstancer?.setSplatBudget(maxTotal);
    this.markDynamicDirty();
  }

  /** Set the Gaussian splat 2D low-pass dilation (fullness). */
  setSplatDilation(dilation: number): void {
    this.splatRenderer?.setDilation(dilation);
    this.actorSplatRenderer?.setDilation(dilation);
    this.markSceneDirty();
  }

  /** Toggle diagnostic linear→sRGB encoding for Gaussian SH colour. */
  setSplatLinearToSrgbEncoding(enabled: boolean): void {
    this.splatRenderer?.setLinearToSrgbEncoding(enabled);
    this.actorSplatRenderer?.setLinearToSrgbEncoding(enabled);
    this.markSceneDirty();
  }

  /** Cap the Gaussian splat depth re-sort (refresh) rate; `fps <= 0` = realtime. */
  setSplatRefreshFps(fps: number): void {
    this.splatRenderer?.setRefreshFps(fps);
    this.actorSplatRenderer?.setRefreshFps(fps);
  }

  /**
   * Enable/disable the per-frame GPU compute depth sort. When on (and the
   * texture-array path + compute are available) splats are sorted on the GPU
   * inside the render encoder with zero latency, eliminating the worker-sort lag
   * that blurs continuous chase/front-cam playback. Falls back to the CPU sort.
   */
  setSplatGpuSort(enabled: boolean): void {
    // Persist so a splat renderer created LATER (lazy, on first upload) still
    // picks up the desired state at its creation site.
    this.splatGpuSortEnabled = enabled;
    this.splatRenderer?.setGpuSort(enabled);
    this.actorSplatRenderer?.setGpuSort(enabled);
    this.markSceneDirty();
  }

  /**
   * Enable/disable culling of splats outside the view frustum in the GPU sort
   * (default on). Lossless for a settled camera; a diagnostic escape hatch.
   */
  setSplatFrustumCull(enabled: boolean): void {
    this.splatFrustumCullEnabled = enabled;
    this.splatRenderer?.setFrustumCull(enabled);
    this.actorSplatRenderer?.setFrustumCull(enabled);
    this.markSceneDirty();
  }

  /**
   * Cap the static scene's drawn splats at about `maxSplats` while the camera
   * moves (small on-screen splats are thinned; a settled camera re-renders at
   * full quality). `0` keeps every splat always.
   */
  setSplatInteractiveBudget(maxSplats: number): void {
    this.splatInteractiveBudget = Math.max(0, Math.floor(maxSplats));
    this.splatRenderer?.setInteractiveBudget(this.splatInteractiveBudget);
    this.markSceneDirty();
  }

  /**
   * Keep the static scene on its budgeted (thinned) order while content animates with
   * a still camera (e.g. trajectory playback), instead of redrawing every splat each
   * frame; releasing it re-renders at full quality. See `setSplatInteractiveBudget`.
   */
  setSplatInteractiveHold(hold: boolean): void {
    this.splatInteractiveHold = hold;
    this.splatRenderer?.setInteractiveHold(hold);
    this.markSceneDirty();
  }

  /**
   * Cap the static scene's drawn splats at about `maxSplats` even once the camera
   * settles, so a huge cloud never submits a multi-second frame. `0` (default)
   * renders a settled camera at full quality. See `setSplatInteractiveBudget`.
   */
  setSplatSettledBudget(maxSplats: number): void {
    this.splatSettledBudget = Math.max(0, Math.floor(maxSplats));
    this.splatRenderer?.setSettledBudget(this.splatSettledBudget);
    this.markSceneDirty();
  }

  /** Diagnostic: splats the static scene's last GPU sort kept (see `SplatRenderer.readVisibleCount`). */
  async getSplatVisibleCount(): Promise<number | null> {
    return (await this.splatRenderer?.readVisibleCount()) ?? null;
  }

  /**
   * Enable/disable the static scene's depth-only occluder pass. With it on, the
   * scene's opaque splat cores write depth after their colour draw, so dynamic
   * actor (NPC/ego) splats behind buildings, trees or walls are correctly hidden
   * instead of always compositing on top.
   */
  setSplatOccluderDepth(
    enabled: boolean,
    options?: { alphaMin?: number; sigma?: number; depthBias?: number },
  ): void {
    this.splatOccluderDepthEnabled = enabled;
    if (options) this.splatOccluderOptions = { ...this.splatOccluderOptions, ...options };
    this.splatRenderer?.setOccluderDepth(enabled, this.splatOccluderOptions);
    this.markSceneDirty();
  }

  /**
   * Show/hide the static scene (point cloud + splats + ground mesh) without
   * discarding its GPU buffers, so hide/show and 2D/3D toggles need no reload.
   * Dynamic actors (NPC/ego) are unaffected.
   */
  setStaticSceneVisible(visible: boolean): void {
    this.staticSceneVisible = visible;
    this.markSceneDirty();
  }

  /**
   * Show/hide ONLY the static scene's Gaussian splats; its point cloud and ground
   * mesh stay subject to {@link setStaticSceneVisible}. GPU buffers are retained,
   * so re-showing needs no re-decode/re-upload.
   */
  setSceneSplatsVisible(visible: boolean): void {
    this.sceneSplatsVisible = visible;
    this.markSceneDirty();
  }

  /** Upload lane line vertex data (7 floats per vertex: x,y,z,r,g,b,a). */
  uploadLaneLineVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      if (this.laneLineMeshes.length === 0) return;
      for (const m of this.laneLineMeshes) { m.vertexBuffer.destroy(); }
      this.laneLineMeshes = [];
      this.markSceneDirty();
      return;
    }
    uploadMeshData(this.device, this.laneLineMeshes, vertexData);
    this.markSceneDirty();
  }

  /**
   * Upload native-width lane-mark ribbons (11 floats per vertex, from
   * `generate_lane_line_ribbon_vertices`). Unlike {@link uploadLaneLineVertices}
   * these stay visible at any zoom without regeneration.
   */
  uploadLaneLineRibbonVertices(vertexData: Float32Array): void {
    if (vertexData.length === 0) {
      if (this.laneRibbonMeshes.length === 0) return;
      disposeMeshes(this.laneRibbonMeshes);
      this.markSceneDirty();
      return;
    }
    uploadMeshData(this.device, this.laneRibbonMeshes, vertexData, LANE_RIBBON_FLOATS);
    this.markSceneDirty();
  }

  /**
   * Upload spline knot preview geometry: Catmull-Rom smooth curve + tangent handles + knot markers.
   * Pass an empty array to clear the preview.
   * Vertex format: 7 floats per vertex (x, y, z, r, g, b, a), triangle-list.
   *
   * @param isDrawMode When true, tangent handle endpoint X-squares are hidden so
   *   only the tangent reference lines and knot markers are shown (draw-mode style).
   */
  setSplinePreviewKnots(
    knots: Array<[number, number, number]>,
    tangentOverrides?: Record<number, [number, number, number]>,
    isDrawMode = false,
    skipCurve = false,
  ): void {
    this.markerRenderer.setSplinePreviewKnots(knots, tangentOverrides, this.getMetersPerPixel(), this.clearColor, isDrawMode, skipCurve);
    this.markSceneDirty();
  }

  /**
   * Upload pre-computed curve vertex data (e.g. road center line from WASM)
   * as the spline curve mesh. Used in geometry-edit mode where the connecting
   * line should be the actual road reference line, not a Hermite approximation.
   */
  setCurveFromVertexData(data: Float32Array): void {
    this.markerRenderer.setCurveFromVertexData(data);
    this.markSceneDirty();
  }

  /**
   * Rebuild spline control-point marker geometry with screen-space constant sizes.
   * Optionally updates hover/selection state before rebuilding.
   */
  refreshSplineMarkers(
    hovered?: { index: number; type: 'knot' | 'in' | 'out' } | null,
    selected?: { index: number; type: 'knot' | 'in' | 'out' } | null,
  ): void {
    this.markerRenderer.refreshSplineMarkers(this.getMetersPerPixel(), this.clearColor, hovered, selected);
    this.markSceneDirty();
  }

  /** Compute bounding box of vertex data and move camera to see all geometry. */
  fitToVertices(vertexData?: Float32Array): void {
    // In incremental mode `lastVertexData` may be stale, so recombine the
    // registry's current road + extras geometry for an accurate bound.
    let data = vertexData;
    if (!data && this.roadRegistry) {
      data = combineRegistryVertices(this.roadRegistry);
    }
    data = data ?? this.lastVertexData ?? undefined;
    if (!data || data.length === 0) return;
    this.cameraController.fitToVertices(data);
  }

  /**
   * Pan the camera to center on the AABB of the given vertex data.
   * Unlike fitToVertices, the camera distance (zoom level) is preserved.
   */
  panToCenter(vertexData: Float32Array): void {
    this.cameraController.panToCenter(vertexData);
  }

  /** Resize the viewport (CSS px; render targets are scaled by the pixel ratio). */
  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.cssWidth = width;
    this.cssHeight = height;
    this.width = Math.max(1, Math.round(width * this.pixelRatio));
    this.height = Math.max(1, Math.round(height * this.pixelRatio));
    const canvas = this.context?.canvas as HTMLCanvasElement | OffscreenCanvas | undefined;
    if (canvas && (canvas.width !== this.width || canvas.height !== this.height)) {
      canvas.width = this.width;
      canvas.height = this.height;
    }
    this.markSceneDirty();
    this.cameraController.setViewportSize(width, height);
    this.depthTexture?.destroy();
    this.msaaTexture?.destroy();
    this.msaaTexture = null;
    this.depthTexture = createDepthTexture(this.device, this.width, this.height);
    this.msaaTexture = MSAA_SAMPLE_COUNT > 1
      ? createMsaaTexture(this.device, this.format, this.width, this.height)
      : null;
  }

  /**
   * Mark the scene as needing a re-render.  Called automatically by upload/
   * visibility methods; external code (e.g. overlay updates) can call this too.
   */
  markSceneDirty(): void {
    this.staticRevision++;
    this.sceneDirty = true;
    this.renderLoop?.wakeUp();
  }

  /** Like {@link markSceneDirty}, for changes confined to actors, paths and gizmos. */
  private markDynamicDirty(): void {
    this.sceneDirty = true;
    this.renderLoop?.wakeUp();
  }

  /**
   * Subscribe to "an asynchronous splat depth sort just landed" notifications.
   * The CPU worker sort delivers its order (and frustum-visible count) one or
   * more frames after the camera moved, and `markSceneDirty()` only wakes an
   * internal render loop — which embedding hosts never start. Without this hook
   * such a host keeps showing the pre-sort frame (wrong blend order, stale
   * visible count) until something else happens to repaint, the classic "nudge
   * the mouse and it looks right again" symptom. Pass `null` to unsubscribe.
   */
  onSplatOrderChanged(callback: (() => void) | null): void {
    this.splatOrderChangedCallback = callback;
  }

  private notifySplatOrderChanged(): void {
    this.markSceneDirty();
    this.splatOrderChangedCallback?.();
  }

  private notifyActorSplatOrderChanged(): void {
    this.markDynamicDirty();
    this.splatOrderChangedCallback?.();
  }

  /**
   * Place the 2D orthographic camera at an absolute world center with an
   * explicit zoom (meters per screen pixel). For external map hosts (e.g. the
   * rnk-next Leaflet adapter) that drive the camera directly. No-op outside 2D.
   */
  set2DView(centerX: number, centerY: number, metersPerPixel: number): void {
    this.cameraController.set2DView(centerX, centerY, metersPerPixel);
    this.markSceneDirty();
  }

  /**
   * Force a single synchronous frame. Useful when the host drives rendering
   * explicitly (no internal render loop) — e.g. after a camera/data change from
   * an embedding map control. Safe to call before/after init lifecycle bounds.
   */
  render(): void {
    if (this.deviceLost || this.disposed || !this.device) return;
    this.sceneDirty = true;
    this.cameraController.isViewDirty = true;
    // Host-driven frames bypass the render loop's onRender, so feed the FPS stats here.
    this.frameStats = updateFrameStats(this.frameStats, performance.now());
    this.renderFrame();
  }

  /**
   * Smoothed render-loop performance snapshot (FPS, frame time, splat count).
   *
   * FPS/frame time reflect only frames the (idle-aware) loop actually drew, so
   * when the scene is static and the loop parks, `lastRenderTs` stops advancing
   * — consumers should treat a stale `lastRenderTs` as "idle" rather than a
   * genuine low frame rate.
   */
  getRenderStats(): RenderStats {
    const splatCount =
      (this.splatRenderer?.count ?? 0) + (this.actorSplatRenderer?.count ?? 0);
    return {
      fps: frameTimeToFps(this.frameStats.frameTimeMs),
      frameTimeMs: this.frameStats.frameTimeMs,
      splatCount,
      lastRenderTs: this.frameStats.lastRenderTs,
    };
  }

  /**
   * Show or hide the frame-timings overlay over the bottom left of the canvas. It shows
   * measurements, with no text that explains them, and draws no conclusion from them about what
   * is slow. Readings that have a reference come with a verdict: FPS (full / dropping /
   * stuttering, against a full 60 fps), and how much of the time the GPU is busy, at most 100%
   * like the utilization of a system monitor (its time per drawn frame times the frames drawn per
   * second; normal below 50%, high from 50%, full from 85%), with its time per frame. Plus a
   * graph of the frame rate of the last 180 drawn frames (60 fps at the top, a line at 30, bars
   * coloured like the FPS verdict). When some frames reuse the cached static layer, the overlay
   * says how many: they skip that layer, so their GPU time is not comparable with a redraw's. A
   * scene with Gaussian splats also gets a row with the splats drawn and loaded (see
   * {@link SplatCountSource}) and one with the time of a GPU depth sort, which has no verdict.
   * Below those: an estimate of the GPU memory the renderer holds (the sizes of the buffers and
   * textures it created; WebGPU has no real figure), and the frames of the last ten seconds that
   * took over 50 ms to produce (Chromium only; one without a script can also be the GPU
   * waiting). GPU time needs `timestamp-query` (the overlay says so without it) and costs a small
   * readback per frame, so it is off by default. A switch turned on before `init()` takes effect
   * once the renderer has a device.
   *
   * `options.locale` is the host's language: `zh*` for Chinese, anything else for English; the
   * browser's language when omitted.
   */
  setPerfOverlay(enabled: boolean, options?: { locale?: string }): void {
    this.perf.setLocale(options?.locale);
    this.perf.setEnabled(enabled);
    if (!enabled) return;
    // The overlay only advances on drawn frames: draw one now so it has a first sample even on an
    // idle scene. A host that drives frames itself has no render loop to wake, so draw directly.
    if (this.renderLoop) this.markDynamicDirty();
    else this.render();
  }

  /**
   * Render the current frame and return it as a PNG data URL (empty string on
   * failure). Convenience wrapper over {@link captureFrame} for hosts that want
   * a non-null string (e.g. thumbnail generation in rnk-next).
   */
  toDataURL(): string {
    return this.captureFrame() ?? '';
  }

  /**
   * Force a synchronous render and immediately capture the canvas content.
   * This ensures the WebGPU canvas has valid pixels when toDataURL() is called
   * (before the compositor can expire the frame).
   *
   * @param options.transparent - If true, renders with transparent clear color
   *   and excludes grid/axis so the export has a clean transparent background.
   * @param options.fitToContent - If true, temporarily fits the camera to show
   *   all road content before rendering, then restores the original camera.
   */
  captureFrame(options?: { transparent?: boolean; fitToContent?: boolean }): string | null {
    return captureFrameImpl(this as unknown as RendererFrameInternals, options);
  }

  /** Start the render loop (render-on-demand: stops when idle, wakes on events). */
  start(): void {
    this.cameraController.reportScale();
    // Wake the loop whenever the camera controller marks the view as dirty.
    this.cameraController.setViewDirtyCallback(() => this.renderLoop?.wakeUp());
    this.renderLoop = createRenderLoop({
      isDirty: () => {
        // Keep rendering while fly mode keys are pressed
        if (this.cameraController.isFlyMode && this.flyKeyboard.isAnyKeyPressed()) {
          return true;
        }
        // Keep polling while icon/sign textures are still fetching so they pop in without user input.
        if (this.textureManager?.hasPendingLoads()) {
          return true;
        }
        // The frame-timings overlay only advances on drawn frames, so keep drawing while it is on.
        if (this.perf.enabled) {
          return true;
        }
        return this.sceneDirty || this.cameraController.isViewDirty;
      },
      onRender: () => {
        const now = performance.now();
        // Process fly movement each frame
        if (this.cameraController.isFlyMode && this.flyKeyboard.isAnyKeyPressed()) {
          const dt = this.lastFrameTime > 0 ? Math.min((now - this.lastFrameTime) / 1000, 0.1) : 0.016;
          const mv = this.flyKeyboard.getMovementVector();
          this.cameraController.flyMove(mv.forward, mv.right, mv.up, dt, mv.sprint);
        }
        this.lastFrameTime = now;
        this.frameStats = updateFrameStats(this.frameStats, now);
        this.renderFrame();
      },
      onDirtyCleared: () => {
        this.sceneDirty = false;
        this.cameraController.isViewDirty = false;
      },
    });
    this.renderLoop.start();
  }

  /** Stop the render loop. */
  stop(): void {
    this.renderLoop?.stop();
    this.renderLoop = null;
  }

  /** Clear the vertex data cache so the next uploadRoadVertices triggers auto-fit.
   * Call this when switching to a completely new project. Also tears down the
   * incremental per-road registry and road meshes so stale roads from the
   * previous project cannot linger (the next upload rebuilds from scratch). */
  clearVertexCache(): void {
    this.lastVertexData = null;
    if (this.roadRegistry) {
      disposeRoadMeshRegistry(this.roadRegistry);
      this.roadRegistry = null;
    }
    disposeMeshes(this.meshes);
    this.meshes = [];
    this.mergedRoadVertexCount = 0;
    this.mergedExtrasVertexCount = 0;
    this.markSceneDirty();
  }

  /** Dispose all GPU resources. */
  dispose(): void {
    // Mark as disposed first so any in-flight async init() bails out.
    this.disposed = true;
    this.stop();
    this.flyKeyboard.detach();
    this.mouseControlsCleanup?.();
    this.mouseControlsCleanup = null;
    this.perf.dispose();
    if (this.roadRegistry) {
      disposeRoadMeshRegistry(this.roadRegistry);
      this.roadRegistry = null;
      this.meshes = [];
    }
    this.mergedRoadVertexCount = 0;
    this.mergedExtrasVertexCount = 0;
    disposeMeshes(this.meshes);
    disposeMeshes(this.junctionMeshes);
    disposeMeshes(this.laneLineMeshes);
    disposeMeshes(this.laneRibbonMeshes);
    disposeMeshes(this.overlayMeshes);
    disposeMeshes(this.actorMeshes);
    disposeMeshes(this.actorOverlayMeshes);
    disposeMeshes(this.pathMeshes);
    this.clearPointCloudModeBuffers();
    disposeMeshes(this.actorPointCloudMeshes);
    this.groundMesh?.vertexBuffer.destroy();
    this.groundMesh?.indexBuffer.destroy();
    this.groundMesh = null;
    this.egoMesh?.vertexBuffer.destroy();
    this.egoMesh?.indexBuffer.destroy();
    this.egoMesh = null;
    this.splatRenderer?.dispose();
    this.splatRenderer = null;
    this.actorSplatRenderer?.dispose();
    this.actorSplatRenderer = null;
    this.actorSplatInstancer?.dispose();
    this.actorSplatInstancer = null;
    this.markerRenderer.dispose();
    disposeMeshes(this.highlightMeshes);
    disposeMeshes(this.linkHighlightMeshes);
    disposeMeshes(this.hoverMeshes);
    this.depthTexture?.destroy();
    this.msaaTexture?.destroy();
    this.staticLayerCache = disposeStaticLayerCache(this.staticLayerCache);
    this.gridUniformBuffer?.destroy();
    this.basicUniformBuffer?.destroy();
    this.laneRibbonUniformBuffer?.destroy();
    this.spriteRenderer?.destroy();
    this.textureManager?.destroy();
    // Release the canvas from this device so a subsequent renderer can
    // configure it cleanly without a device-mismatch error.
    this.context?.unconfigure();
    this.device?.destroy();
  }

  // --- Private ---

  private renderFrame(): void {
    // Splat content can appear/disappear or be toggled at any time; settle the ratio before drawing.
    this.applyPixelRatio(this.effectivePixelRatio());
    renderFrameImpl(this as unknown as RendererFrameInternals);
  }

  private createGridPipeline(): void {
    const result = createGridPipelineFn(this.device, this.format);
    this.gridPipeline = result.pipeline;
    this.gridBindGroup = result.bindGroup;
    this.gridUniformBuffer = result.uniformBuffer;
  }

  private createBasicPipeline(): void {
    const result = createBasicPipelines(this.device, this.format);
    this.basicShaderModule = result.shaderModule;
    this.basicPipeline = result.pipeline;
    this.highlightPipeline = result.highlightPipeline;
    this.actorPipeline = result.actorPipeline;
    this.actorDepthWritePipeline = result.actorDepthWritePipeline;
    this.actorOverlayPipeline = result.actorOverlayPipeline;
    this.basicBindGroup = result.bindGroup;
    this.basicBindGroupLayout = result.bindGroupLayout;
    this.basicUniformBuffer = result.uniformBuffer;

    const ribbon = createLaneRibbonPipeline(this.device, this.format);
    this.laneRibbonPipeline = ribbon.pipeline;
    this.laneRibbonBindGroup = ribbon.bindGroup;
    this.laneRibbonUniformBuffer = ribbon.uniformBuffer;
  }

  // @internal Pipeline factories available for future use
  // These create pipelines with different vertex layouts (LineVertex, BillboardVertex)

  private _laneLinePipeline: GPURenderPipeline | null = null;
  private _billboardPipeline: GPURenderPipeline | null = null;

  /** Create lane line pipeline (LineVertex layout: 10 floats). Lazy-created. */
  createLaneLinePipeline(): GPURenderPipeline {
    if (this._laneLinePipeline) return this._laneLinePipeline;
    this._laneLinePipeline = createLaneLinePipelineFn(this.device, this.format, this.basicShaderModule);
    return this._laneLinePipeline;
  }

  /** Create billboard pipeline (BillboardVertex layout: 11 floats). Lazy-created. */
  createBillboardPipeline(): GPURenderPipeline {
    if (this._billboardPipeline) return this._billboardPipeline;
    this._billboardPipeline = createBillboardPipelineFn(this.device, this.format, this.basicShaderModule);
    return this._billboardPipeline;
  }

  /** Initialize the texture manager and sprite renderer. */
  private manifestReady: Promise<void> = Promise.resolve();

  private initSpriteRenderer(): void {
    const textureManager = new TextureManager(this.device);
    this.textureManager = textureManager;
    this.spriteRenderer = new SpriteRenderer(this.device, textureManager);
    this.spriteRenderer.init(this.format);
    // Ensure asset URL resolver is ready before loading manifest
    this.manifestReady = initAssetResolver().then(() =>
      textureManager.loadManifest()
    ).then(() => {
      console.info('[Renderer] Texture manifest loaded');
      // Warm the cache for every known icon so first-time placement doesn't
      // stall on a cold fetch; runs in the background, not awaited here.
      textureManager.preload(textureManager.getAllTextureUrls()).then(() => this.markSceneDirty());
    });
  }

  /** Wait until texture manifest is loaded. */
  async waitForManifest(): Promise<void> {
    return this.manifestReady;
  }

  /** Upload billboard sprite data (traffic lights, road signs). */
  uploadSpriteData(sprites: SpriteInstance[]): void {
    if (!this.spriteRenderer) return;
    this.spriteRenderer.uploadSprites(sprites);
    this.markSceneDirty();
  }

  /** Upload road paint textured quad data. */
  uploadPaintData(paints: PaintInstance[]): void {
    if (!this.spriteRenderer) return;
    this.spriteRenderer.uploadPaints(paints);
    this.markSceneDirty();
  }

  /** Get the texture manager (for resolving signal type → texture URL). */
  getTextureManager(): TextureManager | null {
    return this.textureManager;
  }

  private setupMouseControls(canvas: HTMLCanvasElement): void {
    this.mouseControlsCleanup = setupRendererInput(canvas, {
      cameraController: this.cameraController,
      markerRenderer: this.markerRenderer,
      flyKeyboard: this.flyKeyboard,
      getRenderLoop: () => this.renderLoop,
      pickControlPointAtScreen: (sx, sy) => this.pickControlPointAtScreen(sx, sy),
      refreshSplineMarkers: (hovered, selected) => this.refreshSplineMarkers(hovered, selected),
      onControlPointHovered: () => this.onControlPointHovered,
      markSceneDirty: () => this.markSceneDirty(),
    });
  }

  /** Lock camera controls (pan/orbit/zoom) — used during spline knot dragging. */
  lockCamera(): void {
    this.cameraController.lock();
  }

  /** Unlock camera controls. */
  unlockCamera(): void {
    this.cameraController.unlock();
  }

  /** True while the user is panning/orbiting with a mouse button held down. */
  get pointerDragging(): boolean {
    return this.cameraController.pointerDragging;
  }

  /** True while the camera is in free-roaming fly/pilot mode. */
  get isFlyMode(): boolean {
    return this.cameraController.isFlyMode;
  }

  /** Current fly speed in meters per second (for status bar display). */
  get flySpeed(): number {
    return this.cameraController.flySpeed;
  }

  /** Return the distance from camera to its target point. */
  getCameraDistance(): number {
    return this.cameraController.getCameraDistance();
  }

  /** Apply a screen-space pan delta (client pixel coordinates). Used by touch gesture handler. */
  applyPan(canvas: HTMLCanvasElement, prevClientXY: [number, number], currClientXY: [number, number]): void {
    this.cameraController.applyPan(canvas, prevClientXY, currClientXY);
  }

  /** Apply a zoom scale factor (>1 zooms out, <1 zooms in). Used by touch pinch gesture handler. */
  applyZoomFactor(factor: number): void {
    this.cameraController.applyZoomFactor(factor);
  }
}

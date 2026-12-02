/**
 * An estimate of the GPU memory the renderer holds. WebGPU has no call that says how much memory a
 * device uses (or has), so this adds up what the renderer asked for: the sizes of the buffers and
 * textures it created and has not destroyed. PlayCanvas's VRAM stat works the same way. Drivers add
 * padding and alignment, and the swap chain is not made through the device, so the real figure is
 * somewhat higher.
 */

export interface GpuMemoryUsage {
  /** Buffers and textures together, in bytes. */
  bytes: number;
  bufferBytes: number;
  textureBytes: number;
  buffers: number;
  textures: number;
}

/** What the overlay reads the estimate from. */
export interface GpuMemorySource {
  read(): GpuMemoryUsage | null;
}

type Kind = 'buffer' | 'texture';

export class GpuMemoryTally implements GpuMemorySource {
  private bufferTotal = 0;
  private textureTotal = 0;
  private buffers = 0;
  private textures = 0;

  /** Count a resource; the returned function takes it off again, once however often it is called. */
  add(kind: Kind, bytes: number): () => void {
    const size = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    this.change(kind, 1, size);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.change(kind, -1, -size);
    };
  }

  read(): GpuMemoryUsage {
    return {
      bytes: this.bufferTotal + this.textureTotal,
      bufferBytes: this.bufferTotal,
      textureBytes: this.textureTotal,
      buffers: this.buffers,
      textures: this.textures,
    };
  }

  private change(kind: Kind, count: number, bytes: number): void {
    if (kind === 'buffer') {
      this.buffers += count;
      this.bufferTotal += bytes;
    } else {
      this.textures += count;
      this.textureTotal += bytes;
    }
  }
}

const BYTES_PER_PIXEL: Readonly<Record<string, number>> = {
  r8unorm: 1,
  r8snorm: 1,
  r8uint: 1,
  r8sint: 1,
  stencil8: 1,
  r16unorm: 2,
  r16snorm: 2,
  r16uint: 2,
  r16sint: 2,
  r16float: 2,
  rg8unorm: 2,
  rg8snorm: 2,
  rg8uint: 2,
  rg8sint: 2,
  depth16unorm: 2,
  r32uint: 4,
  r32sint: 4,
  r32float: 4,
  rg16uint: 4,
  rg16sint: 4,
  rg16float: 4,
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  rgba8snorm: 4,
  rgba8uint: 4,
  rgba8sint: 4,
  bgra8unorm: 4,
  'bgra8unorm-srgb': 4,
  rgb9e5ufloat: 4,
  rgb10a2uint: 4,
  rgb10a2unorm: 4,
  rg11b10ufloat: 4,
  depth24plus: 4,
  'depth24plus-stencil8': 4,
  depth32float: 4,
  rg32uint: 8,
  rg32sint: 8,
  rg32float: 8,
  rgba16uint: 8,
  rgba16sint: 8,
  rgba16float: 8,
  // 32-bit depth plus 8-bit stencil is laid out in 8 bytes
  'depth32float-stencil8': 8,
  rgba32uint: 16,
  rgba32sint: 16,
  rgba32float: 16,
};

/** Block-compressed formats: the bytes of a block spread over its pixels. */
function compressedBytesPerPixel(format: string): number | undefined {
  const astc = /^astc-(\d+)x(\d+)-/.exec(format);
  if (astc) return 16 / (Number(astc[1]) * Number(astc[2]));
  if (/^(bc1|bc4|etc2-rgb8|eac-r11)/.test(format)) return 0.5;
  if (/^(bc2|bc3|bc5|bc6h|bc7|etc2-rgba8|eac-rg11)/.test(format)) return 1;
  return undefined;
}

function extent(size: GPUExtent3DStrict): [number, number, number] {
  if (typeof (size as Iterable<number>)[Symbol.iterator] === 'function') {
    const [width = 1, height = 1, depth = 1] = Array.from(size as Iterable<number>);
    return [width, height, depth];
  }
  const dict = size as GPUExtent3DDictStrict;
  return [dict.width, dict.height ?? 1, dict.depthOrArrayLayers ?? 1];
}

/** The bytes a texture takes: every mip level and layer, times the sample count. A format it does not know counts as 4 bytes a pixel. */
export function textureBytes(descriptor: GPUTextureDescriptor): number {
  const [width, height, depth] = extent(descriptor.size);
  if (![width, height, depth].every(Number.isFinite)) return 0;
  const perPixel = BYTES_PER_PIXEL[descriptor.format] ?? compressedBytesPerPixel(descriptor.format) ?? 4;
  const volume = descriptor.dimension === '3d';
  const levels = Math.max(1, descriptor.mipLevelCount ?? 1);
  let pixels = 0;
  for (let level = 0; level < levels; level++) {
    const layers = volume ? Math.max(1, depth >> level) : depth;
    pixels += Math.max(1, width >> level) * Math.max(1, height >> level) * layers;
  }
  return Math.round(pixels * perPixel * (descriptor.sampleCount ?? 1));
}

/** Gives back the count of a resource that was dropped without being destroyed, once the browser collects it. */
const dropped =
  typeof FinalizationRegistry === 'undefined' ? null : new FinalizationRegistry<() => void>((release) => release());

/** Count every buffer and texture `device` creates from now on, until each is destroyed. */
export function watchDeviceMemory(device: GPUDevice, tally: GpuMemoryTally): void {
  const watch = <T extends { destroy(): void }>(resource: T, kind: Kind, bytes: number): T => {
    const release = tally.add(kind, bytes);
    const destroy = resource.destroy.bind(resource);
    resource.destroy = () => {
      release();
      dropped?.unregister(resource);
      destroy();
    };
    dropped?.register(resource, release, resource);
    return resource;
  };
  const createBuffer = device.createBuffer.bind(device);
  const createTexture = device.createTexture.bind(device);
  device.createBuffer = (descriptor) => watch(createBuffer(descriptor), 'buffer', descriptor.size);
  device.createTexture = (descriptor) => watch(createTexture(descriptor), 'texture', textureBytes(descriptor));
}

const tallies = new WeakMap<object, GpuMemoryTally>();

/**
 * The tally of a device, started on the first call, so call it before the renderer creates anything
 * on the device. Only a real `GPUDevice` is watched: a test double keeps the methods it was built
 * with, and gets `null`.
 */
export function trackGpuMemory(device: GPUDevice): GpuMemoryTally | null {
  if (typeof GPUDevice === 'undefined' || !(device instanceof GPUDevice)) return null;
  let tally = tallies.get(device);
  if (!tally) {
    tally = new GpuMemoryTally();
    watchDeviceMemory(device, tally);
    tallies.set(device, tally);
  }
  return tally;
}

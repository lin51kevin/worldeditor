import { afterEach, describe, expect, it, vi } from 'vitest';
import { GpuMemoryTally, textureBytes, trackGpuMemory, watchDeviceMemory } from './gpuMemory';

const MB = 1024 * 1024;

describe('GpuMemoryTally', () => {
  it('should start empty', () => {
    expect(new GpuMemoryTally().read()).toEqual({ bytes: 0, bufferBytes: 0, textureBytes: 0, buffers: 0, textures: 0 });
  });

  it('should add up buffers and textures separately', () => {
    const tally = new GpuMemoryTally();
    tally.add('buffer', 1000);
    tally.add('buffer', 24);
    tally.add('texture', 4096);

    expect(tally.read()).toEqual({ bytes: 5120, bufferBytes: 1024, textureBytes: 4096, buffers: 2, textures: 1 });
  });

  it('should take a resource off once, however often it is released', () => {
    const tally = new GpuMemoryTally();
    const release = tally.add('buffer', 1000);
    tally.add('buffer', 500);

    release();
    release();

    expect(tally.read()).toMatchObject({ bufferBytes: 500, buffers: 1 });
  });

  it('should count a resource of no known size as present but empty', () => {
    const tally = new GpuMemoryTally();
    tally.add('texture', Number.NaN);
    tally.add('texture', -5);

    expect(tally.read()).toMatchObject({ textureBytes: 0, textures: 2 });
  });
});

describe('textureBytes', () => {
  const descriptor = (over: Partial<GPUTextureDescriptor> = {}): GPUTextureDescriptor => ({
    size: [1024, 1024],
    format: 'rgba8unorm',
    usage: 0,
    ...over,
  });

  it('should size a plain 2D texture from its format', () => {
    expect(textureBytes(descriptor())).toBe(4 * MB);
    expect(textureBytes(descriptor({ size: [1500, 900], format: 'depth32float' }))).toBe(5_400_000);
    expect(textureBytes(descriptor({ size: { width: 64, height: 64 }, format: 'r8unorm' }))).toBe(4096);
  });

  it('should count every layer of an array texture', () => {
    expect(textureBytes(descriptor({ size: [256, 256, 6], format: 'rgba16float' }))).toBe(256 * 256 * 6 * 8);
  });

  it('should add the whole mip chain', () => {
    // 1024² down to 1x1: 4 bytes times 1048576 + 262144 + ... + 1 pixels
    expect(textureBytes(descriptor({ mipLevelCount: 11 }))).toBe(4 * 1_398_101);
  });

  it('should multiply by the sample count', () => {
    expect(textureBytes(descriptor({ size: [1500, 900], format: 'bgra8unorm', sampleCount: 4 }))).toBe(21_600_000);
  });

  it('should shrink the depth of a 3D texture with each mip, but not the layers of an array', () => {
    expect(textureBytes(descriptor({ size: [8, 8, 8], dimension: '3d', mipLevelCount: 2 }))).toBe(
      8 * 8 * 8 * 4 + 4 * 4 * 4 * 4,
    );
    expect(textureBytes(descriptor({ size: [8, 8, 8], mipLevelCount: 2 }))).toBe(8 * 8 * 8 * 4 + 4 * 4 * 8 * 4);
  });

  it('should size block-compressed formats by the bytes of a block', () => {
    expect(textureBytes(descriptor({ size: [256, 256], format: 'bc7-rgba-unorm' }))).toBe(65_536);
    expect(textureBytes(descriptor({ size: [256, 256], format: 'bc1-rgba-unorm' }))).toBe(32_768);
    expect(textureBytes(descriptor({ size: [256, 256], format: 'astc-8x8-unorm' }))).toBe(16_384);
  });

  it('should assume four bytes a pixel for a format it does not know', () => {
    expect(textureBytes(descriptor({ format: 'some-new-format' as GPUTextureFormat }))).toBe(4 * MB);
  });

  it('should say nothing is held for a size that makes no sense', () => {
    expect(textureBytes(descriptor({ size: [Number.NaN, 10] }))).toBe(0);
  });
});

describe('watchDeviceMemory', () => {
  /** A device whose resources are plain objects with a spy for `destroy`. */
  function fakeDevice() {
    const destroys: Array<ReturnType<typeof vi.fn>> = [];
    const make = () => {
      const destroy = vi.fn();
      destroys.push(destroy);
      return { destroy };
    };
    const createBuffer = vi.fn(make);
    const createTexture = vi.fn(make);
    const device = { createBuffer, createTexture } as unknown as GPUDevice;
    return { device, createBuffer, createTexture, destroys };
  }

  it('should count buffers and textures from the moment they are created', () => {
    const { device } = fakeDevice();
    const tally = new GpuMemoryTally();
    watchDeviceMemory(device, tally);

    device.createBuffer({ size: 1000, usage: 0 });
    device.createTexture({ size: [64, 64], format: 'rgba8unorm', usage: 0 });

    expect(tally.read()).toEqual({ bytes: 1000 + 16_384, bufferBytes: 1000, textureBytes: 16_384, buffers: 1, textures: 1 });
  });

  it('should pass the descriptor on and return the very object the device made', () => {
    const { device, createBuffer } = fakeDevice();
    watchDeviceMemory(device, new GpuMemoryTally());
    const descriptor = { size: 16, usage: 0, label: 'x' };

    const buffer = device.createBuffer(descriptor);

    expect(createBuffer).toHaveBeenCalledWith(descriptor);
    expect(buffer).toBe(createBuffer.mock.results[0]?.value);
  });

  it('should take a resource off when it is destroyed, and still destroy it', () => {
    const { device, destroys } = fakeDevice();
    const tally = new GpuMemoryTally();
    watchDeviceMemory(device, tally);
    const buffer = device.createBuffer({ size: 1000, usage: 0 });
    device.createBuffer({ size: 500, usage: 0 });

    buffer.destroy();

    expect(destroys[0]).toHaveBeenCalledTimes(1);
    expect(tally.read()).toMatchObject({ bufferBytes: 500, buffers: 1 });
  });

  it('should not subtract a resource twice when it is destroyed twice', () => {
    const { device } = fakeDevice();
    const tally = new GpuMemoryTally();
    watchDeviceMemory(device, tally);
    const texture = device.createTexture({ size: [64, 64], format: 'rgba8unorm', usage: 0 });
    device.createTexture({ size: [64, 64], format: 'rgba8unorm', usage: 0 });

    texture.destroy();
    texture.destroy();

    expect(tally.read()).toMatchObject({ textureBytes: 16_384, textures: 1 });
  });

  it('should leave the tally alone when creating a resource throws', () => {
    const { device, createBuffer } = fakeDevice();
    createBuffer.mockImplementationOnce(() => {
      throw new RangeError('too big');
    });
    const tally = new GpuMemoryTally();
    watchDeviceMemory(device, tally);

    expect(() => device.createBuffer({ size: 2 ** 40, usage: 0 })).toThrow(RangeError);
    expect(tally.read().buffers).toBe(0);
  });
});

describe('trackGpuMemory', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('should leave a device that is not a real GPUDevice alone', () => {
    const device = { createBuffer: vi.fn(), createTexture: vi.fn() } as unknown as GPUDevice;
    const { createBuffer, createTexture } = device;

    expect(trackGpuMemory(device)).toBeNull();
    expect(device.createBuffer).toBe(createBuffer);
    expect(device.createTexture).toBe(createTexture);
  });

  it('should watch a real device, and only once', () => {
    class FakeGPUDevice {
      createBuffer = vi.fn(() => ({ destroy: vi.fn() }));
      createTexture = vi.fn(() => ({ destroy: vi.fn() }));
    }
    vi.stubGlobal('GPUDevice', FakeGPUDevice);
    const device = new FakeGPUDevice() as unknown as GPUDevice;

    const tally = trackGpuMemory(device);
    const again = trackGpuMemory(device);
    device.createBuffer({ size: 10, usage: 0 });

    expect(tally).not.toBeNull();
    expect(again).toBe(tally);
    expect(tally?.read().bufferBytes).toBe(10);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTrajectoryConfigStore } from '../stores/trajectoryConfigStore';
import { buildSceneContent } from './trajectoryActorModels';

vi.mock('../services', () => ({ getPlatformService: vi.fn() }));
vi.mock('../workers/pointcloudBridge', () => ({
  workerLoadGaussianSplats: vi.fn(),
  workerFreeGaussianSplats: vi.fn(),
}));

const PLY_QUAD = [
  'ply',
  'format ascii 1.0',
  'element vertex 3',
  'property float x',
  'property float y',
  'property float z',
  'element face 1',
  'property list uchar int vertex_indices',
  'end_header',
  '0 0 0',
  '1 0 0',
  '0 1 0',
  '3 0 1 2',
  '',
].join('\n');

const PLY_POINTS = [
  'ply',
  'format ascii 1.0',
  'element vertex 2',
  'property float x',
  'property float y',
  'property float z',
  'end_header',
  '0 0 0',
  '1 1 1',
  '',
].join('\n');

function fakeFile(name: string, content: string): File {
  const bytes = new TextEncoder().encode(content);
  return {
    name,
    slice: (start: number, end: number) => ({
      arrayBuffer: async () => bytes.slice(start, end).buffer,
    }),
    arrayBuffer: async () => bytes.slice().buffer,
  } as unknown as File;
}

function selectScene(name: string, content: string): void {
  const store = useTrajectoryConfigStore.getState();
  store.setScan({
    npcs: [],
    scenes: [],
    roads: [{ key: name, name, file: fakeFile(name, content) }],
    trajectories: [],
  });
  store.setScenePly(name);
}

describe('buildSceneContent', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    useTrajectoryConfigStore.getState().reset();
    localStorage.clear();
  });

  it('should return null when no scene is configured', async () => {
    expect(await buildSceneContent()).toBeNull();
  });

  it('should load a non-Gaussian PLY with faces as a ground mesh', async () => {
    selectScene('road_mesh.ply', PLY_QUAD);
    const scene = await buildSceneContent();
    expect(scene?.kind).toBe('mesh');
    if (scene?.kind === 'mesh') expect(Array.from(scene.indices)).toEqual([0, 1, 2]);
  });

  it('should fall back to points for a non-Gaussian PLY without faces', async () => {
    selectScene('road_mesh.ply', PLY_POINTS);
    const scene = await buildSceneContent();
    expect(scene?.kind).toBe('points');
  });

  it('should reject a .glb that is not a valid GLB', async () => {
    selectScene('road_mesh.glb', 'nope');
    await expect(buildSceneContent()).rejects.toThrow(/not a valid GLB/);
  });
});

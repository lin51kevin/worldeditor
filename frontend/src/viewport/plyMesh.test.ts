import { describe, expect, it } from 'vitest';
import { parsePlyMesh } from './plyMesh';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const BINARY_HEADER = [
  'ply',
  'format binary_little_endian 1.0',
  'element vertex 4',
  'property float x',
  'property float y',
  'property float z',
  'property uchar red',
  'property uchar green',
  'property uchar blue',
  'property uchar alpha',
  'element face 1',
  'property list uchar int vertex_indices',
  'end_header',
  '',
].join('\n');

function binaryQuad(): Uint8Array {
  const vertexBytes = new ArrayBuffer(4 * 16);
  const view = new DataView(vertexBytes);
  const pts = [
    [0, 0, 1],
    [10, 0, 1],
    [10, 5, 2],
    [0, 5, 2],
  ];
  pts.forEach((p, i) => {
    const o = i * 16;
    view.setFloat32(o, p[0]!, true);
    view.setFloat32(o + 4, p[1]!, true);
    view.setFloat32(o + 8, p[2]!, true);
    view.setUint8(o + 12, 255);
    view.setUint8(o + 13, 0);
    view.setUint8(o + 14, 51);
    view.setUint8(o + 15, 255);
  });
  const faceBytes = new ArrayBuffer(1 + 4 * 4);
  const fv = new DataView(faceBytes);
  fv.setUint8(0, 4);
  [0, 1, 2, 3].forEach((idx, i) => fv.setInt32(1 + i * 4, idx, true));
  return concat(enc(BINARY_HEADER), new Uint8Array(vertexBytes), new Uint8Array(faceBytes));
}

describe('parsePlyMesh', () => {
  it('should read binary vertices, colours and fan-triangulate a quad face', () => {
    const mesh = parsePlyMesh(binaryQuad());
    expect(mesh.vertexCount).toBe(4);
    expect(Array.from(mesh.vertices.slice(7, 14))).toEqual([10, 0, 1, 1, 0, 51 / 255, 1].map((v) => Math.fround(v)));
    expect(Array.from(mesh.indices ?? [])).toEqual([0, 1, 2, 0, 2, 3]);
    expect(mesh.min).toEqual([0, 0, 1]);
    expect(mesh.max).toEqual([10, 5, 2]);
  });

  it('should return null indices when the file has no face element', () => {
    const text = [
      'ply',
      'format ascii 1.0',
      'element vertex 2',
      'property float x',
      'property float y',
      'property float z',
      'end_header',
      '1 2 3',
      '4 5 6',
      '',
    ].join('\n');
    const mesh = parsePlyMesh(enc(text));
    expect(mesh.indices).toBeNull();
    expect(mesh.vertexCount).toBe(2);
    // Missing colour channels default to light grey, opaque.
    expect(Array.from(mesh.vertices.slice(3, 7))).toEqual([0.75, 0.75, 0.75, 1]);
  });

  it('should parse ASCII faces', () => {
    const text = [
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
    expect(Array.from(parsePlyMesh(enc(text)).indices ?? [])).toEqual([0, 1, 2]);
  });

  it('should reject big-endian and non-PLY input', () => {
    expect(() => parsePlyMesh(enc('ply\nformat binary_big_endian 1.0\nend_header\n'))).toThrow(/Big-endian/);
    expect(() => parsePlyMesh(enc('not a ply'))).toThrow(/Not a PLY/);
  });

  it('should reject truncated binary data', () => {
    const bytes = binaryQuad();
    expect(() => parsePlyMesh(bytes.subarray(0, bytes.length - 30))).toThrow(/Unexpected end/);
  });
});

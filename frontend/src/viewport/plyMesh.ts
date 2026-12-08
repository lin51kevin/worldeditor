/**
 * Minimal PLY triangle-mesh / coloured-vertex loader.
 *
 * Reads the `vertex` element (`x,y,z` + optional `red/green/blue/alpha`) into the
 * renderer's interleaved 7-float layout (`x, y, z, r, g, b, a`). When a `face`
 * element is present its polygons are fan-triangulated into a 32-bit index
 * buffer; otherwise `indices` is `null` and the caller renders the vertices as a
 * point cloud. Supports `ascii` and `binary_little_endian` bodies.
 *
 * Coordinates are returned exactly as stored (no origin shift).
 */

type ScalarType = 'i8' | 'u8' | 'i16' | 'u16' | 'i32' | 'u32' | 'f32' | 'f64';

const SCALAR_ALIASES: Record<string, ScalarType> = {
  char: 'i8', int8: 'i8',
  uchar: 'u8', uint8: 'u8',
  short: 'i16', int16: 'i16',
  ushort: 'u16', uint16: 'u16',
  int: 'i32', int32: 'i32',
  uint: 'u32', uint32: 'u32',
  float: 'f32', float32: 'f32',
  double: 'f64', float64: 'f64',
};

const SCALAR_BYTES: Record<ScalarType, number> = {
  i8: 1, u8: 1, i16: 2, u16: 2, i32: 4, u32: 4, f32: 4, f64: 8,
};

const HEADER_PROBE_BYTES = 64 * 1024;
const DEFAULT_GREY = 0.75;

interface PlyProperty {
  name: string;
  type: ScalarType;
  /** Present for `property list <countType> <type> <name>`. */
  countType?: ScalarType;
}

interface PlyElement {
  name: string;
  count: number;
  props: PlyProperty[];
}

interface PlyHeader {
  binary: boolean;
  elements: PlyElement[];
  dataOffset: number;
}

/** Result of parsing a PLY vertex/face payload. */
export interface PlyMeshResult {
  /** Interleaved vertex data: `x, y, z, r, g, b, a` per vertex (colour in 0..1). */
  vertices: Float32Array;
  /** Triangle indices, or `null` when the file has no usable faces. */
  indices: Uint32Array | null;
  vertexCount: number;
  min: [number, number, number];
  max: [number, number, number];
}

function parseScalar(token: string | undefined): ScalarType {
  const type = token ? SCALAR_ALIASES[token] : undefined;
  if (!type) throw new Error(`Unsupported PLY property type: ${token ?? '(missing)'}`);
  return type;
}

function parseHeader(bytes: Uint8Array): PlyHeader {
  const probe = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, HEADER_PROBE_BYTES)));
  const endIdx = probe.indexOf('end_header');
  if (!probe.startsWith('ply') || endIdx < 0) throw new Error('Not a PLY file');

  let dataOffset = endIdx + 'end_header'.length;
  if (probe[dataOffset] === '\r') dataOffset++;
  if (probe[dataOffset] === '\n') dataOffset++;

  let binary = false;
  const elements: PlyElement[] = [];
  for (const line of probe.slice(0, endIdx).split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    switch (parts[0]) {
      case 'format':
        if (parts[1] === 'binary_big_endian') throw new Error('Big-endian PLY is not supported');
        binary = parts[1] === 'binary_little_endian';
        break;
      case 'element':
        elements.push({ name: parts[1] ?? '', count: Number(parts[2]) || 0, props: [] });
        break;
      case 'property': {
        const element = elements[elements.length - 1];
        if (!element) break;
        if (parts[1] === 'list') {
          element.props.push({
            name: parts[4] ?? '',
            countType: parseScalar(parts[2]),
            type: parseScalar(parts[3]),
          });
        } else {
          element.props.push({ name: parts[2] ?? '', type: parseScalar(parts[1]) });
        }
        break;
      }
      default:
        break;
    }
  }
  return { binary, elements, dataOffset };
}

/** Sequential scalar reader over a binary or ASCII PLY body. */
interface ValueReader {
  read(type: ScalarType): number;
}

function binaryReader(bytes: Uint8Array, offset: number): ValueReader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = offset;
  return {
    read(type) {
      if (pos + SCALAR_BYTES[type] > view.byteLength) throw new Error('Unexpected end of PLY data');
      let value: number;
      switch (type) {
        case 'i8': value = view.getInt8(pos); break;
        case 'u8': value = view.getUint8(pos); break;
        case 'i16': value = view.getInt16(pos, true); break;
        case 'u16': value = view.getUint16(pos, true); break;
        case 'i32': value = view.getInt32(pos, true); break;
        case 'u32': value = view.getUint32(pos, true); break;
        case 'f32': value = view.getFloat32(pos, true); break;
        default: value = view.getFloat64(pos, true); break;
      }
      pos += SCALAR_BYTES[type];
      return value;
    },
  };
}

function asciiReader(bytes: Uint8Array, offset: number): ValueReader {
  const tokens = new TextDecoder('utf-8').decode(bytes.subarray(offset)).split(/\s+/).filter(Boolean);
  let pos = 0;
  return {
    read() {
      const token = tokens[pos++];
      if (token === undefined) throw new Error('Unexpected end of PLY data');
      return Number(token);
    },
  };
}

/** Colour channel → 0..1 (integer types are 0..255, floats pass through). */
function normalizeColor(value: number, type: ScalarType): number {
  return type === 'f32' || type === 'f64' ? value : value / 255;
}

/** Parse a PLY into coloured vertices plus optional fan-triangulated face indices. */
export function parsePlyMesh(bytes: Uint8Array): PlyMeshResult {
  const header = parseHeader(bytes);
  const reader = header.binary
    ? binaryReader(bytes, header.dataOffset)
    : asciiReader(bytes, header.dataOffset);

  let vertices = new Float32Array(0);
  let vertexCount = 0;
  const indexList: number[] = [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (const element of header.elements) {
    if (element.name === 'vertex') {
      const names = element.props.map((p) => p.name);
      const [ix, iy, iz] = ['x', 'y', 'z'].map((n) => names.indexOf(n)) as [number, number, number];
      if (ix < 0 || iy < 0 || iz < 0) throw new Error('PLY vertex element has no x/y/z');
      const ir = names.indexOf('red');
      const ig = names.indexOf('green');
      const ib = names.indexOf('blue');
      const ia = names.indexOf('alpha');

      vertexCount = element.count;
      vertices = new Float32Array(vertexCount * 7);
      const row = new Float64Array(element.props.length);
      for (let v = 0; v < vertexCount; v++) {
        for (let p = 0; p < element.props.length; p++) {
          const prop = element.props[p]!;
          if (prop.countType) {
            const n = reader.read(prop.countType);
            for (let k = 0; k < n; k++) reader.read(prop.type);
            row[p] = 0;
          } else {
            row[p] = reader.read(prop.type);
          }
        }
        const o = v * 7;
        const x = row[ix]!, y = row[iy]!, z = row[iz]!;
        vertices[o] = x;
        vertices[o + 1] = y;
        vertices[o + 2] = z;
        vertices[o + 3] = ir >= 0 ? normalizeColor(row[ir]!, element.props[ir]!.type) : DEFAULT_GREY;
        vertices[o + 4] = ig >= 0 ? normalizeColor(row[ig]!, element.props[ig]!.type) : DEFAULT_GREY;
        vertices[o + 5] = ib >= 0 ? normalizeColor(row[ib]!, element.props[ib]!.type) : DEFAULT_GREY;
        vertices[o + 6] = ia >= 0 ? normalizeColor(row[ia]!, element.props[ia]!.type) : 1;
        if (x < min[0]) min[0] = x; if (x > max[0]) max[0] = x;
        if (y < min[1]) min[1] = y; if (y > max[1]) max[1] = y;
        if (z < min[2]) min[2] = z; if (z > max[2]) max[2] = z;
      }
    } else {
      const isFace = element.name === 'face';
      for (let f = 0; f < element.count; f++) {
        for (const prop of element.props) {
          if (!prop.countType) {
            reader.read(prop.type);
            continue;
          }
          const n = reader.read(prop.countType);
          const isIndexList = isFace && (prop.name === 'vertex_indices' || prop.name === 'vertex_index');
          const poly: number[] = [];
          for (let k = 0; k < n; k++) {
            const value = reader.read(prop.type);
            if (isIndexList) poly.push(value);
          }
          for (let k = 1; k + 1 < poly.length; k++) indexList.push(poly[0]!, poly[k]!, poly[k + 1]!);
        }
      }
    }
  }

  if (vertexCount === 0) throw new Error('PLY has no vertices');

  return {
    vertices,
    indices: indexList.length > 0 ? new Uint32Array(indexList) : null,
    vertexCount,
    min,
    max,
  };
}

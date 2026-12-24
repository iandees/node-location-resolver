// Storage layout, shared with the builder in bootstrap/.
//
// Object `nodes/{page}` covers PAGE_SIZE consecutive ids, split into blocks of
// BLOCK_SIZE ids so that a lookup or update decodes only what it touches:
//   uint32 LE  PAGE_MAGIC
//   uint32 LE  × (BLOCKS_PER_PAGE + 1): where each block starts, then the end
//   blocks, each empty (zero length) or:
//     uint8            1 if a deleted bitmap follows, else 0
//     32 bytes         bitmap of ids that have a location
//     32 bytes         bitmap of those that were deleted (only if flagged)
//     varint pairs     lon then lat * 1e7 for each id in the first bitmap, as
//                      the zigzagged int32 difference from the previous one

export const PAGE_SIZE = 65536;
export const BLOCK_SIZE = 256;
export const BLOCKS_PER_PAGE = PAGE_SIZE / BLOCK_SIZE;
export const PAGE_MAGIC = 0x31524c4e; // "NLR1"

const HEADER_BYTES = 4 + 4 * (BLOCKS_PER_PAGE + 1);
const BITMAP_BYTES = BLOCK_SIZE / 8;
const HAS_DELETED = 1;
// Flag, two bitmaps, and two five-byte varints per id.
const MAX_BLOCK_BYTES = 1 + 2 * BITMAP_BYTES + BLOCK_SIZE * 10;

export const STATUS_MISSING = 0;
export const STATUS_PRESENT = 1;
export const STATUS_DELETED = 2;

export const pageOf = (id: number) => Math.floor(id / PAGE_SIZE);
export const slotOf = (id: number) => id % PAGE_SIZE;
export const pageKey = (page: number) => `nodes/${page}`;
export const bundleKey = (sequence: number) => `diffs/${sequence}`;
export const STATE_KEY = "state.json";

export interface Locations {
  /** lon, lat pairs in units of 1e-7 degrees. Zero when missing. */
  coords: Int32Array;
  /** One STATUS_* value per node. */
  status: Uint8Array;
}

export const emptyLocations = (count: number): Locations => ({
  coords: new Int32Array(count * 2),
  status: new Uint8Array(count),
});

/** The encoded bytes of each block of a page, as views into it. */
export function splitPage(page: Uint8Array): Uint8Array[] {
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  if (page.byteLength < HEADER_BYTES || view.getUint32(0, true) !== PAGE_MAGIC) {
    throw new Error("not a node page");
  }
  return Array.from({ length: BLOCKS_PER_PAGE }, (_, i) =>
    page.subarray(view.getUint32(4 + i * 4, true), view.getUint32(8 + i * 4, true)),
  );
}

export function joinPage(blocks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(blocks.reduce((total, b) => total + b.length, HEADER_BYTES));
  const view = new DataView(out.buffer);
  view.setUint32(0, PAGE_MAGIC, true);
  let offset = HEADER_BYTES;
  blocks.forEach((block, i) => {
    view.setUint32(4 + i * 4, offset, true);
    out.set(block, offset);
    offset += block.length;
  });
  view.setUint32(4 + BLOCKS_PER_PAGE * 4, offset, true);
  return out;
}

export function decodeBlock(bytes: Uint8Array): Locations {
  const out = emptyLocations(BLOCK_SIZE);
  if (bytes.length === 0) return out;
  const hasDeleted = (bytes[0]! & HAS_DELETED) !== 0;
  let at = 1 + BITMAP_BYTES * (hasDeleted ? 2 : 1);
  const next = (): number => {
    let value = 0;
    let scale = 1;
    let byte: number;
    do {
      byte = bytes[at++]!;
      value += (byte & 0x7f) * scale;
      scale *= 128;
    } while (byte & 0x80);
    return (value >>> 1) ^ -(value & 1);
  };
  let lon = 0;
  let lat = 0;
  for (let slot = 0; slot < BLOCK_SIZE; slot++) {
    const bit = 1 << (slot & 7);
    if ((bytes[1 + (slot >> 3)]! & bit) === 0) continue;
    lon = (lon + next()) | 0;
    lat = (lat + next()) | 0;
    out.coords[slot * 2] = lon;
    out.coords[slot * 2 + 1] = lat;
    const deleted = hasDeleted && (bytes[1 + BITMAP_BYTES + (slot >> 3)]! & bit) !== 0;
    out.status[slot] = deleted ? STATUS_DELETED : STATUS_PRESENT;
  }
  return out;
}

export function encodeBlock({ coords, status }: Locations): Uint8Array<ArrayBuffer> {
  if (!status.some((s) => s !== STATUS_MISSING)) return new Uint8Array(0);
  const hasDeleted = status.includes(STATUS_DELETED);
  const out = new Uint8Array(MAX_BLOCK_BYTES);
  out[0] = hasDeleted ? HAS_DELETED : 0;
  let at = 1 + BITMAP_BYTES * (hasDeleted ? 2 : 1);
  const put = (delta: number) => {
    let value = ((delta << 1) ^ (delta >> 31)) >>> 0;
    for (; value >= 0x80; value >>>= 7) out[at++] = (value & 0x7f) | 0x80;
    out[at++] = value;
  };
  let lon = 0;
  let lat = 0;
  for (let slot = 0; slot < BLOCK_SIZE; slot++) {
    if (status[slot] === STATUS_MISSING) continue;
    const bit = 1 << (slot & 7);
    out[1 + (slot >> 3)]! |= bit;
    if (status[slot] === STATUS_DELETED) out[1 + BITMAP_BYTES + (slot >> 3)]! |= bit;
    put((coords[slot * 2]! - lon) | 0);
    put((coords[slot * 2 + 1]! - lat) | 0);
    lon = coords[slot * 2]!;
    lat = coords[slot * 2 + 1]!;
  }
  return out.slice(0, at);
}

/** `lookup` response body: all coordinate pairs, then all status bytes. */
export function encodeLocations({ coords, status }: Locations): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(status.length * 9);
  const view = new DataView(out.buffer);
  for (let i = 0; i < coords.length; i++) view.setInt32(i * 4, coords[i]!, true);
  out.set(status, status.length * 8);
  return out;
}

/** Diff bundle: uint32 count, uint32 zero, uint64 ids, then an `encodeLocations` body. */
export function encodeBundle(ids: number[], locations: Locations): Uint8Array {
  const body = encodeLocations(locations);
  const out = new Uint8Array(8 + ids.length * 8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, ids.length, true);
  ids.forEach((id, i) => {
    view.setUint32(8 + i * 8, id % 2 ** 32, true);
    view.setUint32(12 + i * 8, Math.floor(id / 2 ** 32), true);
  });
  out.set(body, 8 + ids.length * 8);
  return out;
}

import {
  BLOCK_SIZE,
  BLOCKS_PER_PAGE,
  decodeBlock,
  emptyLocations,
  encodeBlock,
  joinPage,
  type Locations,
  pageKey,
  pageOf,
  slotOf,
  splitPage,
  STATE_KEY,
  STATUS_DELETED,
  STATUS_MISSING,
  STATUS_PRESENT,
} from "./format";

// Above the platform's limit of 6 requests awaiting headers, so that body reads
// overlap; bounded so that in-flight pages stay well within memory limits.
const CONCURRENCY = 12;

export interface State {
  /** Last replication sequence that has been completely applied. */
  sequence: number;
  /** Timestamp of that sequence. */
  timestamp: string;
}

export interface NodeChange {
  id: number;
  deleted: boolean;
  /** Units of 1e-7 degrees. Optional only for deletes. */
  lon?: number;
  lat?: number;
}

export async function readState(bucket: R2Bucket): Promise<State | null> {
  const object = await bucket.get(STATE_KEY);
  return object ? object.json<State>() : null;
}

const STATE_TTL_MS = 5_000;
const cachedStates = new WeakMap<R2Bucket, { state: State; expires: number }>();

/**
 * The state, possibly a few seconds old, saving a read on each lookup. Sequences
 * only advance, so an old one is still a true lower bound on the data's age.
 */
export async function readRecentState(bucket: R2Bucket): Promise<State | null> {
  const cached = cachedStates.get(bucket);
  if (cached && Date.now() < cached.expires) return cached.state;
  const state = await readState(bucket);
  if (state) cachedStates.set(bucket, { state, expires: Date.now() + STATE_TTL_MS });
  return state;
}

export async function writeState(bucket: R2Bucket, state: State): Promise<void> {
  await bucket.put(STATE_KEY, JSON.stringify(state));
}

async function forEachLimit<T>(items: Iterable<T>, fn: (item: T) => Promise<void>): Promise<void> {
  const iterator = items[Symbol.iterator]();
  const worker = async () => {
    for (let next = iterator.next(); !next.done; next = iterator.next()) await fn(next.value);
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

export function groupByPage<T>(items: T[], idOf: (item: T) => number): Map<number, T[]> {
  const pages = new Map<number, T[]>();
  for (const item of items) {
    const page = pageOf(idOf(item));
    const group = pages.get(page);
    if (group) group.push(item);
    else pages.set(page, [item]);
  }
  return pages;
}

/** Decodes blocks of a page on demand, each at most once. */
function blockReader(blocks: Uint8Array[]) {
  const decoded = new Map<number, Locations>();
  return (index: number): Locations => {
    let block = decoded.get(index);
    if (!block) decoded.set(index, (block = decodeBlock(blocks[index]!)));
    return block;
  };
}

/** Looks up `ids`, given their indexes grouped by page. */
export async function lookupPages(
  bucket: R2Bucket,
  ids: number[],
  pages: Map<number, number[]>,
): Promise<Locations> {
  const out = emptyLocations(ids.length);
  await forEachLimit(pages, async ([page, indexes]) => {
    const object = await bucket.get(pageKey(page));
    if (!object) return;
    const read = blockReader(splitPage(new Uint8Array(await object.arrayBuffer())));
    for (const i of indexes) {
      const slot = slotOf(ids[i]!);
      const block = read(Math.floor(slot / BLOCK_SIZE));
      const at = slot % BLOCK_SIZE;
      out.coords[i * 2] = block.coords[at * 2]!;
      out.coords[i * 2 + 1] = block.coords[at * 2 + 1]!;
      out.status[i] = block.status[at]!;
    }
  });
  return out;
}

export function lookup(bucket: R2Bucket, ids: number[]): Promise<Locations> {
  const indexes = ids.map((_, i) => i);
  return lookupPages(bucket, ids, groupByPage(indexes, (i) => ids[i]!));
}

function applyChange({ coords, status }: Locations, at: number, { deleted, lon, lat }: NodeChange): void {
  // A delete keeps the location already held, if there is one.
  if (deleted && status[at] !== STATUS_MISSING) {
    status[at] = STATUS_DELETED;
  } else if (lon !== undefined && lat !== undefined) {
    coords[at * 2] = lon;
    coords[at * 2 + 1] = lat;
    status[at] = deleted ? STATUS_DELETED : STATUS_PRESENT;
  }
}

/**
 * Applies changes in order. Re-applying a run of diffs from any earlier point
 * converges on the same result, so a failed update can simply be retried.
 * There must be only one writer at a time.
 */
export async function applyChanges(bucket: R2Bucket, changes: NodeChange[]): Promise<number> {
  const pages = groupByPage(changes, (c) => c.id);
  await forEachLimit(pages, async ([page, pageChanges]) => {
    const object = await bucket.get(pageKey(page));
    const blocks = object
      ? splitPage(new Uint8Array(await object.arrayBuffer()))
      : Array.from({ length: BLOCKS_PER_PAGE }, () => new Uint8Array(0));
    const read = blockReader(blocks);
    const touched = new Map<number, Locations>();
    for (const change of pageChanges) {
      const slot = slotOf(change.id);
      const index = Math.floor(slot / BLOCK_SIZE);
      const block = read(index);
      touched.set(index, block);
      applyChange(block, slot % BLOCK_SIZE, change);
    }
    for (const [index, block] of touched) blocks[index] = encodeBlock(block);
    await bucket.put(pageKey(page), joinPage(blocks));
  });
  return pages.size;
}

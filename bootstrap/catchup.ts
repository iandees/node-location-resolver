// Brings a local build up to date before it is uploaded. This is far quicker
// than letting the Worker do it, because each page is written once per batch of
// diffs rather than once per diff.
//
//   npm run catchup -- /path/to/build
//
// Safe to interrupt and rerun: applying diffs again converges on the same data.
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { STATE_KEY } from "../src/format";
import { parseDiff } from "../src/osc";
import { parseStateFile, sequencePath } from "../src/replication";
import { applyChanges, type NodeChange, type State } from "../src/store";

const FEEDS = "https://planet.openstreetmap.org/replication";
const DOWNLOADS = 4;

const [dir] = process.argv.slice(2);
if (!dir) throw new Error("usage: npm run catchup -- /path/to/build");

/** Just enough of an R2 bucket, over the build directory, for applyChanges. */
const bucket = {
  async get(key: string) {
    const data = await readFile(join(dir, key)).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!data) return null;
    const arrayBuffer = async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    return { arrayBuffer, json: async () => JSON.parse(data.toString()) };
  },
  async put(key: string, value: string | Uint8Array) {
    // Renamed into place so that an interrupted run leaves no partial page.
    const partial = join(dir, `${key.replace("/", "-")}.partial`);
    await writeFile(partial, value);
    await rename(partial, join(dir, key));
  },
} as unknown as R2Bucket;

async function download(url: string): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "node-location-resolver" },
        signal: AbortSignal.timeout(300_000),
      });
      if (!response.ok) throw new Error(`GET ${url}: ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 6) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
    }
  }
}

const stateOf = async (url: string) => parseStateFile((await download(url)).toString());

/** The newest sequence of a feed published at or before `timestamp`. */
async function sequenceAt(feed: string, timestamp: number): Promise<number> {
  const latest = await stateOf(`${FEEDS}/${feed}/state.txt`);
  if (Date.parse(latest.timestamp) <= timestamp) return latest.sequence;
  const period = feed === "hour" ? 3_600_000 : 60_000;
  // Step back until before the target, then search forwards from there.
  let back = Math.ceil((Date.parse(latest.timestamp) - timestamp) / period) + 2;
  let low: number;
  for (;;) {
    low = latest.sequence - back;
    const state = await stateOf(`${FEEDS}/${feed}/${sequencePath(low)}.state.txt`);
    if (Date.parse(state.timestamp) <= timestamp) break;
    back *= 2;
  }
  let high = latest.sequence;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const state = await stateOf(`${FEEDS}/${feed}/${sequencePath(middle)}.state.txt`);
    if (Date.parse(state.timestamp) <= timestamp) low = middle;
    else high = middle;
  }
  return low;
}

/** Applies diffs `from`..`to` of a feed, `batch` at a time, calling `done` after each. */
async function apply(feed: string, from: number, to: number, batch: number, done: (last: number) => Promise<void>) {
  for (let start = from; start <= to; start += batch) {
    const end = Math.min(to, start + batch - 1);
    const sequences = Array.from({ length: end - start + 1 }, (_, i) => start + i);
    const files: Buffer[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: DOWNLOADS }, async () => {
        while (next < sequences.length) {
          const i = next++;
          files[i] = await download(`${FEEDS}/${feed}/${sequencePath(sequences[i]!)}.osc.gz`);
        }
      }),
    );
    let changes: NodeChange[] = [];
    for (const file of files) changes = changes.concat(parseDiff(gunzipSync(file).toString()).changes);
    const pages = await applyChanges(bucket, changes);
    await done(end);
    console.log(`${feed} ${start}-${end} of ${to}: ${changes.length} changes, ${pages} pages`);
  }
}

const initial: State = JSON.parse(await readFile(join(dir, STATE_KEY), "utf8"));
const since = Date.parse(initial.timestamp);
console.log(`build is at ${initial.timestamp}`);

// Hourly diffs cover most of the gap. state.json counts minutely sequences, so
// it is left alone until the minutely stage.
const hourFrom = (await sequenceAt("hour", since)) + 1;
const hourTo = (await stateOf(`${FEEDS}/hour/state.txt`)).sequence;
let resume = since;
await apply("hour", hourFrom, hourTo, 24, async (last) => {
  resume = Date.parse((await stateOf(`${FEEDS}/hour/${sequencePath(last)}.state.txt`)).timestamp);
});

// Start a little early: replaying a change is harmless, missing one is not.
let minuteFrom = (await sequenceAt("minute", resume - 10 * 60_000)) + 1;
for (;;) {
  const latest = (await stateOf(`${FEEDS}/minute/state.txt`)).sequence;
  if (latest < minuteFrom) break;
  await apply("minute", minuteFrom, latest, 120, async (last) => {
    const state = await stateOf(`${FEEDS}/minute/${sequencePath(last)}.state.txt`);
    await bucket.put(STATE_KEY, JSON.stringify(state));
  });
  const caughtUp = latest - minuteFrom < 5;
  minuteFrom = latest + 1;
  if (caughtUp) break;
}
console.log(`caught up: ${await readFile(join(dir, STATE_KEY), "utf8")}`);

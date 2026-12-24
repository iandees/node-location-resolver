import { DurableObject } from "cloudflare:workers";
import { bundleKey, encodeBundle } from "./format";
import { parseDiff } from "./osc";
import { parseStateFile, sequencePath } from "./replication";
import { applyChanges, lookup, readState, type State, writeState } from "./store";

const TIME_BUDGET_MS = 50_000;
// R2 allows one write per second to a key, and consecutive diffs rewrite the
// same pages (new node ids are sequential).
const MIN_MS_PER_DIFF = 1100;
const USER_AGENT = "node-location-resolver";

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`);
  return response;
}

async function applyDiff(env: Env, sequence: number): Promise<State> {
  const started = Date.now();
  const base = `${env.REPLICATION_URL}/${sequencePath(sequence)}`;
  const [diff, stateFile] = await Promise.all([fetchOk(`${base}.osc.gz`), fetchOk(`${base}.state.txt`)]);
  const xml = await new Response(diff.body!.pipeThrough(new DecompressionStream("gzip"))).text();
  const { changes, touchedIds } = parseDiff(xml);
  const state = parseStateFile(await stateFile.text());

  const pages = await applyChanges(env.NODES, changes);
  // Written before the state advances, so a published sequence always has a bundle.
  await env.NODES.put(bundleKey(sequence), encodeBundle(touchedIds, await lookup(env.NODES, touchedIds)));
  await writeState(env.NODES, state);

  console.log({
    message: "applied diff",
    sequence,
    changes: changes.length,
    touched: touchedIds.length,
    pages,
    ms: Date.now() - started,
  });
  return state;
}

async function catchUp(env: Env): Promise<void> {
  const deadline = Date.now() + TIME_BUDGET_MS;
  let state = await readState(env.NODES);
  if (!state) {
    console.warn({ message: "no state.json in bucket; upload a build first" });
    return;
  }
  const latest = parseStateFile(await (await fetchOk(`${env.REPLICATION_URL}/state.txt`)).text());

  while (state.sequence < latest.sequence && Date.now() < deadline) {
    const pause = new Promise((resolve) => setTimeout(resolve, MIN_MS_PER_DIFF));
    state = await applyDiff(env, state.sequence + 1);
    await pause;
  }
}

/** A single instance, so that only one update ever writes at a time. */
export class Updater extends DurableObject<Env> {
  private running: Promise<void> | null = null;

  tick(): Promise<void> {
    this.running ??= catchUp(this.env).finally(() => {
      this.running = null;
    });
    return this.running;
  }
}

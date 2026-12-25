import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { HTTPException } from "hono/http-exception";
import { bundleKey, encodeLocations, type Locations, STATUS_DELETED, STATUS_MISSING } from "./format";
import page from "./page.html";
import { groupByPage, lookup, lookupPages, readRecentState, readState } from "./store";

import { addLocations, toGeoJson, type Way, wayRefs } from "./way";

export { Updater } from "./updater";

const MAX_IDS = 100_000;
// Each page is one R2 read; the platform allows 10,000 subrequests per request.
const MAX_PAGES = 5_000;
// The playground is open to anyone, so each request is kept cheap.
const PLAYGROUND_MAX_IDS = 20;
const MAX_ID = 2 ** 40;
const OCTET_STREAM = "application/octet-stream";

function fail(status: 400 | 413 | 429 | 503, message: string): never {
  throw new HTTPException(status, { res: Response.json({ error: message }, { status }) });
}

async function readIds(request: Request, maxIds = MAX_IDS): Promise<number[]> {
  let ids: unknown[];
  if (request.headers.get("Content-Type")?.startsWith(OCTET_STREAM)) {
    const body = await request.arrayBuffer();
    if (body.byteLength % 8 !== 0) fail(400, "body must be a sequence of uint64 node ids");
    if (body.byteLength > maxIds * 8) fail(413, `at most ${maxIds} ids per request`);
    const view = new DataView(body);
    ids = Array.from(
      { length: body.byteLength / 8 },
      (_, i) => view.getUint32(i * 8, true) + view.getUint32(i * 8 + 4, true) * 2 ** 32,
    );
  } else {
    const body = await request.json<{ ids?: unknown }>().catch(() => null);
    if (!Array.isArray(body?.ids)) fail(400, 'body must be {"ids": [...]}');
    ids = body.ids;
  }
  if (ids.length > maxIds) fail(413, `at most ${maxIds} ids per request`);
  if (!ids.every((id) => Number.isInteger(id) && (id as number) > 0 && (id as number) < MAX_ID)) {
    fail(400, "ids must be positive integers");
  }
  return ids as number[];
}

function toJson(ids: number[], sequence: number, { coords, status }: Locations) {
  return {
    sequence,
    locations: ids.map((_, i) =>
      status[i] === STATUS_MISSING ? null : [coords[i * 2]! / 1e7, coords[i * 2 + 1]! / 1e7],
    ),
    deleted: ids.filter((_, i) => status[i] === STATUS_DELETED),
  };
}

const app = new Hono<{ Bindings: Env }>();

// The page and its playground need no token.
app.get("/", (c) =>
  c.html(page, 200, {
    "Content-Security-Policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'",
    "Cache-Control": "public, max-age=300",
  }),
);

app.get("/playground/status", async (c) => {
  const state = await readRecentState(c.env.NODES);
  if (!state) fail(503, "no data loaded");
  return c.json(state);
});

app.post("/playground/lookup", async (c) => {
  const client = c.req.header("CF-Connecting-IP") ?? "unknown";
  const { success } = await c.env.PLAYGROUND_LIMIT.limit({ key: client });
  if (!success) fail(429, "too many lookups; wait a minute");
  const ids = await readIds(c.req.raw, PLAYGROUND_MAX_IDS);
  const state = await readRecentState(c.env.NODES);
  if (!state) fail(503, "no data loaded");
  return c.json(toJson(ids, state.sequence, await lookup(c.env.NODES, ids)));
});

// Every request can cost R2 reads, so the whole API needs the token.
app.use("/v1/*", (c, next) => {
  // Fail closed: never serve openly because the secret is missing.
  if (!c.env.API_TOKEN) return Promise.resolve(c.json({ error: "API_TOKEN is not configured" }, 503));
  return bearerAuth<{ Bindings: Env }>({ token: c.env.API_TOKEN })(c, next);
});

app.get("/v1/status", async (c) => {
  const state = await readState(c.env.NODES);
  if (!state) fail(503, "no data loaded");
  const lagSeconds = Math.round((Date.now() - Date.parse(state.timestamp)) / 1000);
  return c.json({ ...state, lagSeconds });
});

app.post("/v1/lookup", async (c) => {
  const ids = await readIds(c.req.raw);
  const pages = groupByPage(
    ids.map((_, i) => i),
    (i) => ids[i]!,
  );
  if (pages.size > MAX_PAGES) {
    fail(413, `ids span ${pages.size} pages, limit is ${MAX_PAGES}; send smaller, sorted batches`);
  }

  // Read before the pages: the results are at least as new as this sequence.
  const state = await readRecentState(c.env.NODES);
  if (!state) fail(503, "no data loaded");
  const locations = await lookupPages(c.env.NODES, ids, pages);
  const headers = { "X-OSM-Sequence": String(state.sequence), "X-OSM-Timestamp": state.timestamp };

  if (c.req.header("Accept")?.includes(OCTET_STREAM)) {
    return c.body(encodeLocations(locations), 200, { ...headers, "Content-Type": OCTET_STREAM });
  }
  return c.json(toJson(ids, state.sequence, locations), 200, headers);
});

app.get("/v1/ways/:id{[0-9]+}", async (c) => {
  const format = c.req.query("format") ?? (c.req.header("Accept")?.includes("application/geo+json") ? "geojson" : "xml");
  if (format !== "xml" && format !== "geojson") fail(400, "format must be xml or geojson");
  const state = await readRecentState(c.env.NODES);
  if (!state) fail(503, "no data loaded");

  const id = c.req.param("id");
  const upstream = await fetch(`${c.env.OSM_API_URL}/way/${id}${format === "geojson" ? ".json" : ""}`, {
    headers: { "User-Agent": "node-location-resolver" },
  });
  if (upstream.status === 404) return c.json({ error: "no such way" }, 404);
  if (upstream.status === 410) return c.json({ error: "way has been deleted" }, 410);
  if (!upstream.ok) return c.json({ error: `OSM API returned ${upstream.status}` }, 502);

  const headers = { "X-OSM-Sequence": String(state.sequence), "X-OSM-Timestamp": state.timestamp };
  if (format === "geojson") {
    const way = (await upstream.json<{ elements: Way[] }>()).elements[0]!;
    const feature = toGeoJson(way, await lookup(c.env.NODES, way.nodes));
    return c.body(JSON.stringify(feature), 200, { ...headers, "Content-Type": "application/geo+json" });
  }
  const xml = await upstream.text();
  return c.body(addLocations(xml, await lookup(c.env.NODES, wayRefs(xml))), 200, {
    ...headers,
    "Content-Type": "application/xml; charset=utf-8",
  });
});

app.get("/v1/diffs/:sequence{[0-9]+}", async (c) => {
  const sequence = Number(c.req.param("sequence"));
  const object = await c.env.NODES.get(bundleKey(sequence));
  if (!object) return c.json({ error: "not processed yet, or expired" }, 404, { "Cache-Control": "no-store" });
  return c.body(object.body, 200, {
    "Content-Type": OCTET_STREAM,
    "Cache-Control": "private, max-age=86400, immutable",
  });
});

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    // Run next to the bucket (ENAM): every diff makes many round trips to it, and
    // the hint only applies when an object is first created, hence the name.
    await env.UPDATER.getByName("updater-enam", { locationHint: "enam" }).tick();
  },
} satisfies ExportedHandler<Env>;

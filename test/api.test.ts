import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { decodeBlock, emptyLocations, encodeBlock, joinPage, PAGE_SIZE, splitPage } from "../src/format";
import { parseDiff } from "../src/osc";
import { applyChanges, lookup, writeState } from "../src/store";
import { parseStateFile, sequencePath } from "../src/replication";

const osc = (body: string) => `<?xml version='1.0' encoding='UTF-8'?>\n<osmChange version="0.6">\n${body}\n</osmChange>`;

const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  exports.default.fetch("https://example.com/v1/lookup", {
    method: "POST",
    body,
    headers: { Authorization: "Bearer test-token", ...headers },
  });

describe("parseDiff", () => {
  it("reads node changes and way references", () => {
    const diff = parseDiff(
      osc(`<create><node id="14517078756" user="a &gt; b" lat="-33.8688197" lon="151.2092955"/></create>
        <modify><way id="1"><nd ref="7"/><nd ref="14517078756"/><tag k="name" v="x"/></way></modify>
        <delete><node id="5" version="2" lat="1" lon="2"/><way id="2"><nd ref="99"/></way></delete>`),
    );
    expect(diff.changes).toEqual([
      { id: 14517078756, deleted: false, lon: 1512092955, lat: -338688197 },
      { id: 5, deleted: true, lon: 20000000, lat: 10000000 },
    ]);
    expect(diff.touchedIds).toEqual([5, 7, 14517078756]);
  });

  it("rejects a truncated document", () => {
    expect(() => parseDiff(`<osmChange><create><node id="1" lat="0" lon="0"/>`)).toThrow(/truncated/);
  });
});

describe("page format", () => {
  // The builder asserts the same bytes, in bootstrap/src/main.rs.
  const golden = "000a000000000000000000000000000000000000000000000000000000000000000a0bf6c7ceb40d8ca4a7da06000100000000000000000000000000000000000000000000000000000000000000ffc7ceb40dffa3a7da06";

  it("matches the builder's encoding", () => {
    const first = emptyLocations(256);
    first.coords.set([5, -6], 2);
    first.coords.set([1_800_000_000, 900_000_000], 6);
    first.status[1] = first.status[3] = 1;
    const second = emptyLocations(256);
    second.coords.set([-1_800_000_000, -900_000_000], 0);
    second.status[0] = 1;
    const blocks = Array.from({ length: 256 }, () => new Uint8Array(0));
    blocks[0] = encodeBlock(first);
    blocks[1] = encodeBlock(second);
    const page = joinPage(blocks);
    expect([...page.subarray(4 + 4 * 257)].map((b) => b.toString(16).padStart(2, "0")).join("")).toBe(golden);
    expect(decodeBlock(splitPage(page)[0]!)).toEqual(first);
    expect(decodeBlock(splitPage(page)[1]!)).toEqual(second);
  });

  it("round-trips random blocks, including wrapping differences", () => {
    for (let round = 0; round < 200; round++) {
      const block = emptyLocations(256);
      for (let slot = 0; slot < 256; slot++) {
        if (Math.random() < 0.3) continue;
        block.status[slot] = Math.random() < 0.05 ? 2 : 1;
        block.coords[slot * 2] = Math.round((Math.random() - 0.5) * 3.6e9);
        block.coords[slot * 2 + 1] = Math.round((Math.random() - 0.5) * 1.8e9);
      }
      expect(decodeBlock(encodeBlock(block))).toEqual(block);
    }
  });
});

describe("store", () => {
  it("round-trips extremes, Null Island and missing nodes across pages", async () => {
    const far = 221 * PAGE_SIZE + PAGE_SIZE - 1;
    await applyChanges(env.NODES, [
      { id: 1, deleted: false, lon: 0, lat: 0 },
      { id: 2, deleted: false, lon: -1_800_000_000, lat: -900_000_000 },
      { id: far, deleted: false, lon: 1_800_000_000, lat: 900_000_000 },
    ]);
    const { coords, status } = await lookup(env.NODES, [far, 3, 1, 2, 10 * PAGE_SIZE]);
    expect([...status]).toEqual([1, 0, 1, 1, 0]);
    expect([...coords]).toEqual([1_800_000_000, 900_000_000, 0, 0, 0, 0, -1_800_000_000, -900_000_000, 0, 0]);
  });

  it("keeps the last location of a deleted node, and can restore it", async () => {
    await applyChanges(env.NODES, [{ id: 40, deleted: false, lon: 5, lat: 6 }]);
    await applyChanges(env.NODES, [{ id: 40, deleted: true }, { id: 41, deleted: true }]);
    let result = await lookup(env.NODES, [40, 41]);
    expect([...result.status]).toEqual([2, 0]);
    expect([...result.coords]).toEqual([5, 6, 0, 0]);

    await applyChanges(env.NODES, [{ id: 40, deleted: false, lon: 7, lat: 8 }]);
    result = await lookup(env.NODES, [40]);
    expect([...result.status]).toEqual([1]);
    expect([...result.coords]).toEqual([7, 8]);
  });
});

describe("API", () => {
  const load = async () => {
    await writeState(env.NODES, { sequence: 123, timestamp: "2026-12-24T00:00:00Z" });
    await applyChanges(env.NODES, [
      { id: 10, deleted: false, lon: -932_650_000, lat: 449_778_000 },
      { id: 11, deleted: true, lon: 10_000_000, lat: 20_000_000 },
    ]);
  };

  it("answers JSON lookups in request order", async () => {
    await load();
    const response = await post(JSON.stringify({ ids: [11, 999, 10] }));
    expect(response.headers.get("X-OSM-Sequence")).toBe("123");
    expect(await response.json()).toEqual({
      sequence: 123,
      locations: [[1, 2], null, [-93.265, 44.9778]],
      deleted: [11],
    });
  });

  it("answers binary lookups", async () => {
    await load();
    const ids = new BigUint64Array([10n, 999n]);
    const response = await post(ids, { "Content-Type": "application/octet-stream", Accept: "application/octet-stream" });
    const body = await response.arrayBuffer();
    expect(body.byteLength).toBe(18);
    expect([...new Int32Array(body, 0, 4)]).toEqual([-932_650_000, 449_778_000, 0, 0]);
    expect([...new Uint8Array(body, 16)]).toEqual([1, 0]);
  });

  it("requires the token on every route", async () => {
    await load();
    for (const path of ["/v1/status", "/v1/diffs/1", "/v1/lookup"]) {
      for (const headers of [{}, { Authorization: "Bearer wrong" }] as Record<string, string>[]) {
        const method = path === "/v1/lookup" ? "POST" : "GET";
        const response = await exports.default.fetch(`https://example.com${path}`, { method, headers });
        expect(response.status).toBe(401);
      }
    }
  });

  it("rejects bad input", async () => {
    for (const body of ["nope", '{"ids":[1.5]}', '{"ids":[-1]}', '{"ids":["1"]}']) {
      expect((await post(body)).status).toBe(400);
    }
    const spread = Array.from({ length: 5001 }, (_, i) => i * PAGE_SIZE + 1);
    expect((await post(JSON.stringify({ ids: spread }))).status).toBe(413);
  });
});

describe("ways", () => {
  const get = (path: string) =>
    exports.default.fetch(`https://example.com${path}`, { headers: { Authorization: "Bearer test-token" } });
  const way = `<osm version="0.6">\n <way id="5" version="2">\n  <nd ref="10"/>\n  <nd ref="777"/>\n  <nd ref="10"/>\n  <tag k="name" v="x"/>\n </way>\n</osm>`;

  it("adds locations to the way's nodes", async () => {
    await writeState(env.NODES, { sequence: 123, timestamp: "2026-12-24T00:00:00Z" });
    await applyChanges(env.NODES, [{ id: 10, deleted: false, lon: -932_650_000, lat: 449_778_000 }]);
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(way));
    const response = await get("/v1/ways/5");
    expect(upstream.mock.calls[0]![0]).toBe("https://api.openstreetmap.org/api/0.6/way/5");
    const nd = '<nd ref="10" lat="44.9778000" lon="-93.2650000"/>';
    // The unknown node is left as it was.
    expect(await response.text()).toBe(way.replaceAll('<nd ref="10"/>', nd));
    upstream.mockRestore();
  });

  it("returns GeoJSON, as an area only when the way is one", async () => {
    await writeState(env.NODES, { sequence: 123, timestamp: "2026-12-24T00:00:00Z" });
    await applyChanges(env.NODES, [
      { id: 20, deleted: false, lon: 0, lat: 0 },
      { id: 21, deleted: false, lon: 0, lat: 10_000_000 },
      { id: 22, deleted: false, lon: 10_000_000, lat: 10_000_000 },
    ]);
    const geojson = async (nodes: number[], tags: Record<string, string>, path = "/v1/ways/6?format=geojson") => {
      const upstream = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => Response.json({ elements: [{ type: "way", id: 6, nodes, tags }] }));
      const response = await get(path);
      expect(upstream.mock.calls[0]![0]).toBe("https://api.openstreetmap.org/api/0.6/way/6.json");
      upstream.mockRestore();
      expect(response.headers.get("Content-Type")).toBe("application/geo+json");
      return response.json();
    };

    // Clockwise in OSM, so reversed for GeoJSON.
    expect(await geojson([20, 21, 22, 20], { building: "yes" })).toEqual({
      type: "Feature",
      id: "way/6",
      properties: { building: "yes" },
      geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 1], [0, 1], [0, 0]]] },
    });
    expect(await geojson([20, 21, 22, 20], { highway: "primary" })).toMatchObject({ geometry: { type: "LineString" } });
    expect(await geojson([20, 999999, 22], {})).toMatchObject({
      geometry: { type: "LineString", coordinates: [[0, 0], [1, 1]] },
      missingNodes: [999999],
    });
    expect((await get("/v1/ways/6?format=kml")).status).toBe(400);
  });

  it("passes on a deleted or unknown way", async () => {
    await writeState(env.NODES, { sequence: 123, timestamp: "2026-12-24T00:00:00Z" });
    for (const [from, to] of [[404, 404], [410, 410], [500, 502]] as const) {
      const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: from }));
      expect((await get("/v1/ways/5")).status).toBe(to);
      upstream.mockRestore();
    }
  });
});

describe("public page and playground", () => {
  const get = (path: string, init?: RequestInit) => exports.default.fetch(`https://example.com${path}`, init);

  it("serves the page without a token", async () => {
    const response = await get("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    expect(await response.text()).toContain("github.com/iandees/node-location-resolver");
  });

  it("looks up a few ids without a token, and no more than 20", async () => {
    await writeState(env.NODES, { sequence: 123, timestamp: "2026-12-24T00:00:00Z" });
    await applyChanges(env.NODES, [{ id: 10, deleted: false, lon: 10_000_000, lat: 20_000_000 }]);
    const ask = (ids: number[]) => get("/playground/lookup", { method: "POST", body: JSON.stringify({ ids }) });
    expect(await (await ask([10, 12345])).json()).toMatchObject({ locations: [[1, 2], null] });
    expect((await ask(Array.from({ length: 21 }, (_, i) => i + 1))).status).toBe(413);
  });
});

it("parses replication state files", () => {
  expect(parseStateFile("#x\nsequenceNumber=7428354\ntimestamp=2026-12-24T02\\:51\\:06Z\n")).toEqual({
    sequence: 7428354,
    timestamp: "2026-12-24T02:51:06Z",
  });
  expect(sequencePath(7428354)).toBe("007/428/354");
});

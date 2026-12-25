# node-location-resolver

Looks up the location of OpenStreetMap nodes by id, kept current from the
minutely replication diffs. A Cloudflare Worker (Hono) over R2.

A running instance describes itself, with a playground, at its root URL.

## API

Every request needs `Authorization: Bearer <API_TOKEN>`.

Coordinates are longitude then latitude. Binary integers are little-endian, and
binary coordinates are degrees × 10⁷.

### `GET /v1/diffs/{sequence}`

The fastest option for minutely consumers. One object holding every node changed
in that diff, plus every node referenced by a way created or modified in it, as
they were after that sequence was applied.

| field  | type                 |
|--------|----------------------|
| count  | uint32               |
| unused | uint32               |
| ids    | uint64 × count, ascending |
| coords | (int32 lon, int32 lat) × count |
| status | uint8 × count: 0 unknown, 1 present, 2 deleted |

Returns 404 until the sequence has been processed, so poll until it succeeds.

It does not include the other nodes of ways that changed only because one of
their nodes moved. Those ways aren't in the diff; if you find them with your own
way index, fetch their nodes with `/v1/lookup`.

### `POST /v1/lookup`

Up to 100,000 ids, spanning at most 5,000 storage pages (65,536 ids each).

- JSON: send `{"ids": [1, 2]}`, receive
  `{"sequence": n, "locations": [[lon, lat], null], "deleted": []}`.
- Binary (faster): send `Content-Type: application/octet-stream` with uint64 ids,
  and `Accept: application/octet-stream` to receive coords then status, laid out
  as above, in request order.

For large batches, split the ids into about four requests by page (`id / 65536`)
and send them in parallel. Each request can only wait on six storage reads at
once, and in testing this made lookups about two to three times faster.

`X-OSM-Sequence` says the data is at least as new as that sequence. An update in
progress may already be visible for some nodes. The number is cached for a few
seconds, so it can trail `/v1/status`.

Deleted nodes keep their last location, but only if they were deleted after the
initial build; planet files don't contain deleted nodes.

```js
const res = await fetch(`${url}/v1/lookup`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/octet-stream",
    Accept: "application/octet-stream",
  },
  body: BigUint64Array.from(ids, BigInt),
});
const body = await res.arrayBuffer();
const coords = new Int32Array(body, 0, ids.length * 2);
const status = new Uint8Array(body, ids.length * 8);
```

### `GET /v1/ways/{id}`

The way as OSM XML, with `lat` and `lon` added to each `nd`. Ways aren't stored
here: each request fetches the way from the OSM API, so respect its
[usage policy](https://operations.osmfoundation.org/policies/api/) and don't use
this in bulk. Nodes the service doesn't know yet are left without coordinates.
Returns 404 for an unknown way and 410 for a deleted one.

With `?format=geojson` (or `Accept: application/geo+json`) the response is a
Feature with the way's tags as properties. A closed way is a Polygon unless it
is tagged `area=no`, or is a `highway` or `barrier` without `area=yes`; otherwise
it is a LineString. Nodes without a location are left out of the geometry and
listed in `missingNodes`.

### `GET /v1/status`

`{"sequence", "timestamp", "lagSeconds"}`.

## Setup

### 1. Create the bucket

```sh
npx wrangler r2 bucket create osm-node-locations
npx wrangler r2 bucket lifecycle add osm-node-locations expire-diffs diffs/ --expire-days 7
```

Use an empty bucket.

### 2. Build locally and upload

The builder reads a planet or extract from a URL, a file, or `-` for stdin, so
the planet never has to be saved to disk:

```sh
cargo build --release --manifest-path bootstrap/Cargo.toml   # needs cmake
bootstrap/target/release/bootstrap \
  https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf /path/to/build
```

A dropped download resumes where it left off, and the builder stops once it has
passed the last node. A failed or killed build starts over, in an empty
directory.

The output mirrors the bucket: `nodes/{page}` files and `state.json`, about
54 GB for the whole planet (December 2026). Keep it out of synced
folders.

`state.json` records where replication resumes: a few hours before the newest
node in the input, found on the replication server. Override with `--sequence`.

Before uploading, apply the diffs published since the planet file was made. This
is much quicker than leaving it to the Worker:

```sh
npm run catchup -- /path/to/build
```

Then upload, using an [rclone R2 remote](https://developers.cloudflare.com/r2/examples/rclone/) named `r2`:

```sh
rclone copy /path/to/build/nodes r2:osm-node-locations/nodes --transfers 64 --checkers 64
# last: the Worker starts updating as soon as it sees this
rclone copyto /path/to/build/state.json r2:osm-node-locations/state.json
```

If the disk can't hold the whole build, run `rclone move` in place of the first
command, repeatedly while the builder is still running and once after it ends.
Page files only appear in `nodes/` once complete.

### 3. Deploy

```sh
npm install
# first deploy: supply the token, from a file containing API_TOKEN=...
npx wrangler deploy --secrets-file /path/to/secrets
```

Later, `npm run deploy` keeps the secret. For `npm run dev`, put `API_TOKEN=...`
in `.dev.vars`.

The cron trigger applies diffs one at a time until caught up, at no more than
about one per second. After `catchup` there is only the time since then to cover; without it, a
week-old planet file takes most of a day. Watch `lagSeconds` in `/v1/status`.

There is one shared token, no rate limiting on the API (the open playground is
limited to 20 ids and 30 requests a minute per address), and each request can cause
thousands of billed R2 reads. Give the token only to callers you trust.

## How it works

Object `nodes/{id / 65536}` holds 65,536 consecutive ids in 256 independently
encoded blocks (see `src/format.ts`). Ids created together tend to be close on
the map, so each location is stored as a varint difference from the previous one:
about 4.9 bytes per node, against 8 uncompressed. A lookup reads each page it
touches once and decodes only the blocks it needs.

Each minute, a cron trigger calls a single Durable Object, which only serves to
stop updates overlapping. For each new diff it rewrites the affected pages in
place (about 30 of them in an average minute), writes the diff bundle, then
advances `state.json`. Re-applying diffs is harmless, so a failed run is retried
from the last recorded sequence.

Data trails the replication feed by up to about a minute, the cron interval.

## Cost

Estimated for one consumer, from list prices and one hour of sampled diffs: about
$14/month, including the $5 Workers Paid plan and roughly $1 of R2 storage. The
upload costs about $1 once. Each further consumer doing a few thousand lookups a
minute adds a dollar or two.

## Development

```sh
npm test
cargo test --manifest-path bootstrap/Cargo.toml
npm run typecheck
npm run dev   # needs .dev.vars; then: curl 'localhost:8787/__scheduled?cron=*+*+*+*+*'
```

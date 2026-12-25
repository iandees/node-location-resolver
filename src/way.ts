// Ways aren't stored here, so their node refs come from the OSM API.
import { type Locations, STATUS_MISSING } from "./format";

/** The way's node ids, in order, from an OSM API response. */
export function wayRefs(xml: string): number[] {
  return Array.from(xml.matchAll(/<nd ref="(\d+)"\s*\/>/g), (match) => Number(match[1]));
}

/** Adds lat and lon to each `nd`, leaving the rest of the document as it was. */
export function addLocations(xml: string, { coords, status }: Locations): string {
  let i = 0;
  return xml.replace(/<nd ref="(\d+)"\s*\/>/g, (element, ref: string) => {
    const at = i++;
    if (status[at] === STATUS_MISSING) return element;
    const lat = (coords[at * 2 + 1]! / 1e7).toFixed(7);
    const lon = (coords[at * 2]! / 1e7).toFixed(7);
    return `<nd ref="${ref}" lat="${lat}" lon="${lon}"/>`;
  });
}

/** A way as the OSM API returns it in JSON. */
export interface Way {
  id: number;
  nodes: number[];
  tags?: Record<string, string>;
}

/** Whether a closed way describes an area rather than a loop such as a roundabout. */
function isArea({ nodes, tags = {} }: Way): boolean {
  if (nodes.length < 4 || nodes[0] !== nodes[nodes.length - 1] || tags.area === "no") return false;
  return tags.area === "yes" || !("highway" in tags || "barrier" in tags);
}

/** GeoJSON wants outer rings counterclockwise. */
function counterclockwise(ring: number[][]): number[][] {
  let twiceArea = 0;
  for (let i = 1; i < ring.length; i++) {
    const [x1, y1] = ring[i - 1] as [number, number];
    const [x2, y2] = ring[i] as [number, number];
    twiceArea += (x2 - x1) * (y2 + y1);
  }
  return twiceArea > 0 ? ring.reverse() : ring;
}

/**
 * A GeoJSON Feature for the way. Nodes without a location are left out of the
 * geometry and listed in `missingNodes`.
 */
export function toGeoJson(way: Way, { coords, status }: Locations) {
  const line: number[][] = [];
  const missing: number[] = [];
  way.nodes.forEach((ref, i) => {
    if (status[i] === STATUS_MISSING) missing.push(ref);
    else line.push([coords[i * 2]! / 1e7, coords[i * 2 + 1]! / 1e7]);
  });
  let geometry = null;
  // A ring with gaps isn't a trustworthy area, so it stays a line.
  if (!missing.length && isArea(way)) geometry = { type: "Polygon", coordinates: [counterclockwise(line)] };
  else if (line.length >= 2) geometry = { type: "LineString", coordinates: line };
  return {
    type: "Feature",
    id: `way/${way.id}`,
    properties: way.tags ?? {},
    geometry,
    ...(missing.length ? { missingNodes: missing } : {}),
  };
}

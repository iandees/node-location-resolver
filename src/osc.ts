// A scanner for the machine-generated OsmChange files on the replication feed.
// Workers have no built-in XML parser, and we need only a few elements.
import type { NodeChange } from "./store";

export interface Diff {
  /** Node creates, modifies and deletes, in document order. */
  changes: NodeChange[];
  /** Every changed node, plus every node referenced by a created or modified way. */
  touchedIds: number[];
}

const TAG = /<(\/?)([A-Za-z]+)((?:\s+[\w:]+="[^"]*")*)\s*\/?>/g;

function attribute(attributes: string, name: string): string | undefined {
  const marker = ` ${name}="`;
  const start = attributes.indexOf(marker);
  if (start === -1) return undefined;
  const from = start + marker.length;
  return attributes.slice(from, attributes.indexOf('"', from));
}

function id(attributes: string, name: string): number {
  const value = Number(attribute(attributes, name));
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`bad ${name} in diff: ${attributes}`);
  return value;
}

function degrees(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Math.round(Number(value) * 1e7);
}

export function parseDiff(xml: string): Diff {
  const changes: NodeChange[] = [];
  const touched = new Set<number>();
  let action = "";
  let complete = false;

  for (const [, closing, name, attributes = ""] of xml.matchAll(TAG)) {
    if (closing) {
      if (name === "osmChange") complete = true;
      continue;
    }
    if (name === "create" || name === "modify" || name === "delete") {
      action = name;
    } else if (name === "node") {
      const change: NodeChange = {
        id: id(attributes, "id"),
        deleted: action === "delete",
        lon: degrees(attribute(attributes, "lon")),
        lat: degrees(attribute(attributes, "lat")),
      };
      if (!change.deleted && (change.lon === undefined || change.lat === undefined)) {
        throw new Error(`node ${change.id} has no location`);
      }
      changes.push(change);
      touched.add(change.id);
    } else if (name === "nd" && action !== "delete") {
      touched.add(id(attributes, "ref"));
    }
  }

  // Guards against applying a truncated download and then moving past it.
  if (!complete) throw new Error("diff is truncated or not an osmChange document");
  return { changes, touchedIds: [...touched].sort((a, b) => a - b) };
}

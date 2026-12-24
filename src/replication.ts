// Reading the OSM replication feeds, shared by the updater and local catch-up.
import type { State } from "./store";

export function parseStateFile(text: string): State {
  const sequence = /^sequenceNumber=(\d+)$/m.exec(text)?.[1];
  const timestamp = /^timestamp=(.+)$/m.exec(text)?.[1];
  if (!sequence || !timestamp) throw new Error("unrecognised replication state file");
  return { sequence: Number(sequence), timestamp: timestamp.trim().replaceAll("\\:", ":") };
}

export function sequencePath(sequence: number): string {
  const s = String(sequence).padStart(9, "0");
  return `${s.slice(0, 3)}/${s.slice(3, 6)}/${s.slice(6)}`;
}

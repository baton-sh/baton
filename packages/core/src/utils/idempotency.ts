import { createHash, randomUUID } from "node:crypto";

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function makeEventId(...parts: string[]): string {
  return sha256Hex(parts.join("|")).slice(0, 32);
}

export function newId(prefix?: string): string {
  const id = randomUUID();
  return prefix ? `${prefix}_${id.replace(/-/g, "").slice(0, 16)}` : id;
}

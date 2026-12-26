import type { LookupFunction } from "node:net";

export class NotPublic extends Error {}
/** What the server's operator decided about addresses. */
export interface Network {
  /** Hosts with their ports that models may use although they are not public. */
  privateHosts?: string[];
  /** Networks that are refused although they are public, such as "203.0.113.7/32". */
  blocked?: string[];
}
export function isPublic(address: string, blocked?: string[]): boolean;
export function guard(
  url: string,
  network?: Network,
): { lookup?: LookupFunction };

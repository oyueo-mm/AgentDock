// Types for lib.mjs (used by unit tests; the tool itself is plain JS so it runs without a build).
export const REPO: string;
export const RELEASES_API: string;
export const DOWNLOAD_ORIGINS: string[];
export const LIMITS: { zipBytes: number; unpackedBytes: number; entries: number };
export function parseVersion(v: string): number[] | null;
export function compareVersions(a: string, b: string): number;
export interface Asset { name: string; browser_download_url: string; digest?: string }
export function pickStableRelease(releases: unknown): { version: string; tag: string; url: string; zip: Asset; sums?: Asset } | null;
export function sha256(buf: Uint8Array): string;
export function parseSums(text: string): Map<string, string>;
export function verifyDigest(buf: Uint8Array, name: string, src: { digest?: string; sums?: Map<string, string> }):
  { ok: true; sha256: string; sources: string[] } | { ok: false; reason: string };
export function crc32(buf: Uint8Array): number;
export function safeEntryPath(name: string): string | null;
export function readZip(buf: Buffer): Array<{ path: string; data: Buffer }>;
export function securitySurface(m: object): Record<string, string[] | string>;
export function permissionDiff(a: object, b: object): { changed: boolean; expanded: boolean; fields: Array<{ field: string; added: string[]; removed: string[] }> };
export function validateManifest(m: unknown, o: { expectVersion?: string; installed?: { key?: string } | null }): string[];
export function treeHash(files: Array<{ path: string; data: Uint8Array }>): string;
export const PROVENANCE: { repoUri: string; repoId: string; workflowPath: string; signerWorkflow: string; issuer: string; minGh: string };
export function attestationsUrl(hex: string, api?: string): string;
export function bundlesFrom(body: unknown): object[];
export function ghVersionOk(text: string): boolean;
export function checkProvenance(results: unknown, o: { sha256: string; version: string }): { ok: boolean; reason?: string; ref?: string; run?: string };

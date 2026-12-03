// Stored v1 contract. The public reader projects install-purpose files before the download page sees it.
export const releaseBase = '/api/releases';
export const releasePublishBase = '/api/internal/releases';
export type Channel = 'stable' | 'preview';
export interface ReleaseFile {
  name: 'app-release.apk' | 'app-release.aab';
  purpose: 'install' | 'store'; size: number; sha256: string;
}
export interface Release {
  version: string; sequence: number; platform: 'android'; arch: 'universal';
  signature: 'embedded'; notes: string; files: ReleaseFile[];
}
export interface Channels {
  schemaVersion: 1; product: 'jellit'; generation: number;
  stable: Release | null; preview: Release | null;
}
export const fileKey = (r: Release, f: ReleaseFile) => `files/${r.version}/${f.name}`;

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
function file(v: unknown): v is ReleaseFile {
  return record(v) && Object.keys(v).length === 4 && positive(v.size) && typeof v.sha256 === 'string'
    && /^[a-f0-9]{64}$/.test(v.sha256) && ((v.name === 'app-release.apk' && v.purpose === 'install')
    || (v.name === 'app-release.aab' && v.purpose === 'store'));
}
function slot(v: unknown): v is Release | null {
  return v === null || (record(v) && Object.keys(v).length === 7 && positive(v.sequence) && typeof v.version === 'string'
    && /^v\d+\.\d+\.\d+$/.test(v.version) && v.platform === 'android' && v.arch === 'universal'
    && v.signature === 'embedded' && typeof v.notes === 'string' && Array.isArray(v.files)
    && v.files.length <= 2 && v.files.every(file) && new Set(v.files.map(f => f.name)).size === v.files.length);
}
export function isChannels(v: unknown): v is Channels {
  return record(v) && Object.keys(v).length === 5 && v.schemaVersion === 1 && v.product === 'jellit'
    && positive(v.generation) && slot(v.stable) && slot(v.preview) && (!v.stable || !v.preview ||
      (v.stable.version !== v.preview.version && v.stable.sequence < v.preview.sequence));
}

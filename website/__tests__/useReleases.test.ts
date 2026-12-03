import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useReleases } from '../src/hooks/useReleases';

import release from '../../backend/test/fixtures/release-channels.json';

describe('useReleases', () => {
  afterEach(() => vi.restoreAllMocks());

  it('calls only the same-origin official index and returns both APK-only channels', async () => {
    const publicRelease = structuredClone(release);
    publicRelease.stable.files = publicRelease.stable.files.filter(file => file.purpose === 'install');
    publicRelease.preview.files = publicRelease.preview.files.filter(file => file.purpose === 'install');
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => publicRelease } as Response);

    const { result } = renderHook(() => useReleases());
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(spy).toHaveBeenCalledWith(
      '/api/releases/channels', expect.objectContaining({ cache: 'no-store', redirect: 'error' }),
    );
    expect(result.current.release).toEqual(publicRelease);
  });

  it('goes to error when fetch rejects', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'));
    const { result } = renderHook(() => useReleases());
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.release).toBeUndefined();
  });

  it('goes to error on non-2xx', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 404 } as Response);
    const { result } = renderHook(() => useReleases());
    await waitFor(() => expect(result.current.status).toBe('error'));
  });
});

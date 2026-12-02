import { useEffect, useState } from 'react';
import { isChannels, releaseBase, type Channels } from '../../../backend/src/releases/contract';

type State = { status: 'loading' | 'error' | 'ready'; release?: Channels };

export function useReleases() {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`${releaseBase}/channels`, { cache: 'no-store', redirect: 'error', signal: controller.signal })
      .then(async r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const release: unknown = await r.json();
        if (!isChannels(release)) throw new Error('Invalid release index');
        if (!controller.signal.aborted) setState({ status: 'ready', release });
      }).catch(() => { if (!controller.signal.aborted) setState({ status: 'error' }); });
    return () => controller.abort();
  }, [attempt]);
  return { ...state, refetch() { setState({ status: 'loading' }); retry(n => n + 1); } };
}

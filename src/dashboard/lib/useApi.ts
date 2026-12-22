import { useEffect, useState } from 'react';
import { api } from './api';

/** Fetch `url` whenever it changes (or `reloadKey` bumps). `null` skips fetching. */
export function useApi<T>(url: string | null, reloadKey = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!url) return;
    let alive = true;
    // Cancel the request when the page moves on, so it stops holding the connection and the database.
    const ctl = new AbortController();
    setLoading(true);
    setError(null);
    api<T>(url, { signal: ctl.signal })
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
      ctl.abort();
    };
  }, [url, reloadKey]);

  return { data, error, loading, setData };
}

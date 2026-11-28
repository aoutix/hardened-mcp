import { useEffect, useRef, useState } from "react";

/**
 * Load something, and optionally keep it fresh by polling.
 *
 * There is no push channel from the console server, so live views poll. The
 * poll pauses while the tab is hidden: a console left open in a background tab
 * all weekend should not be reading the audit log every two seconds. `deps`
 * restart the load (a new gateway or tenant); `reload` forces one now.
 */
export function useResource<T>(
  load: () => Promise<T>,
  deps: unknown[],
  intervalMs?: number
): { data: T | null; error: string | null; loading: boolean; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let live = true;
    setLoading(true);
    loadRef
      .current()
      .then((value) => {
        if (!live) return;
        setData(value);
        setError(null);
      })
      .catch((err: Error) => live && setError(err.message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  useEffect(() => {
    if (!intervalMs) return;
    const id = setInterval(() => {
      if (!document.hidden) setTick((t) => t + 1);
    }, intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);

  return { data, error, loading, reload: () => setTick((t) => t + 1) };
}

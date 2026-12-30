import { useCallback, useEffect, useRef } from 'react';

/**
 * A stable function that calls the newest `fn` (or nothing when it is undefined), so an
 * effect can call a prop callback without re-running whenever the callback's identity changes.
 */
export function useStableCallback<A extends unknown[]>(fn: ((...args: A) => void) | undefined) {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: A) => latest.current?.(...args), []);
}

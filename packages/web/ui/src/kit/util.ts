import { useEffect, useId, useState } from "react";

/** Join class names, skipping falsy ones. */
export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

/** A value that settles `ms` after its last change; for live previews and search. */
export function useDebounced<T>(value: T, ms = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return settled;
}

/** A stable DOM id, optionally fixed by the caller. */
export function useFieldId(given?: string): string {
  const auto = useId();
  return given ?? `f${auto.replace(/:/g, "")}`;
}

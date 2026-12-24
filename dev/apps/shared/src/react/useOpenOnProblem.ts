import { useState } from "react";

/**
 * Whether a section is open. It opens by itself when a problem shows up inside
 * it, one that was there before it included, and again at each refused Create
 * while the problem stays. The person can close it at any time.
 */
export function useOpenOnProblem(
  hasProblem: boolean,
  refusedCreates: number,
): readonly [open: boolean, setOpen: (open: boolean) => void] {
  const [open, setOpen] = useState(hasProblem);
  const [seen, setSeen] = useState({ hasProblem, refusedCreates });
  if (hasProblem !== seen.hasProblem || refusedCreates !== seen.refusedCreates) {
    setSeen({ hasProblem, refusedCreates });
    if (hasProblem) setOpen(true);
  }
  return [open, setOpen];
}

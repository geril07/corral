/**
 * T3's composer spinner (`components/ui/spinner.tsx`): the primary action turns into it while its
 * request is in flight, so a second Enter or click has a visible reason to do nothing. Its rotation
 * lives in the kit stylesheet beside the reduced-motion pair.
 */
export function Spinner() {
  return (
    <span
      aria-hidden="true"
      data-slot="spinner"
      className="size-3.5 rounded-full border-2 border-current border-t-transparent"
    />
  );
}

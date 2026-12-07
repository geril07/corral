/**
 * Optional server functionality this build implements, named `<area>.<name>.v<N>`. Clients ignore
 * unknown strings and never send a capability-gated request before the server advertises it; the
 * list stays empty until the first optional feature needs gating.
 */
export const SERVER_FEATURES: readonly string[] = [];

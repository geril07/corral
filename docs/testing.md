# Testing

## What earns a permanent test

A test should catch a realistic regression that existing tests, types, schemas and lint would miss.
The consequences of that regression should justify the cost of maintaining the test.

Keep coverage for failures that disrupt normal workflows, break meaningful domain rules or carry a
high cost: lost or corrupted data, compromised permissions or secrets, stuck or lost agent runs,
broken protocol compatibility, unsafe Git operations, failed migrations and documented performance
budgets.

A regression does not have to warrant an emergency release. Losing keyboard control after closing
Settings is worth preventing in a keyboard-first application.

**Verifying a change and keeping a test are separate decisions.** A reproduction, a temporary test,
a scenario run or a visual comparison can establish that a fix works. Zero new permanent tests is
a valid outcome.

## What to leave out

Avoid permanent tests for:

- Guarantees already provided by types, schemas or static analysis.
- Trivial delegation, callback wiring and internal call sequences.
- Components merely mounting or rendering their props.
- Private markup, class names, styling tokens and cosmetic details.
- Library behavior independent of Corral's integration with it.
- Additional inputs that exercise the same behavior without introducing a distinct failure mode.
- Unlikely edge cases with harmless consequences.

The size of an implementation does not determine the value of its tests. A small function enforcing
a permission boundary can deserve more coverage than a large presentation component.

## Test behavior, not implementation

Assert what a user or caller can observe. A refactor that preserves behavior should normally
preserve the test.

Prefer resulting state and externally observable effects over calls to internal collaborators.
An external effect can itself be the contract: an uncertain delivery must not cause Corral to send
the same prompt again.

Test shared behavior once, against the implementation used in production. A test fixture can
provide a minimal environment around that implementation.

When several features share a mechanism, cover its rules and edge cases in one place. At individual
call sites, test only behavior or integration risks specific to that feature.

Similar-looking code is not necessarily shared behavior. Independent implementations can fail
independently.

## Choose the lowest sufficient layer

Use the least expensive environment that can expose the regression.

- **Node:** parsing, transformations, state transitions and domain rules.
- **Integration:** interactions with real storage, files, Git, sockets and processes.
- **Browser:** behavior that depends on a browser, including focus, keyboard interaction, layout and
  component integration.
- **Electron:** desktop-specific behavior and critical workflows through the packaged application.
- **CLI contracts:** compatibility with installed external tools.
- **Performance:** explicit performance or resource budgets.

A scenario may warrant coverage at more than one layer when each catches a different failure.
A keyboard shortcut resolver and the browser's delivery of that shortcut to a focused terminal are
separate concerns.

Extend an existing test or table before adding another case. Avoid repeating a scenario through
wrappers, callers or additional environments.

## Test scratch

Each suite coordinator creates one run directory under `os.tmpdir()/corral-test-<uid>/runs/`
(`test/temp-root.ts`), with `run.json` recording the owning pid, boot and process start time. Node
workers get `TMPDIR` inside the run, so `os.tmpdir()` fixtures land under it; browser fixtures
resolve their directories from the run the global setup assigns. Only the coordinator deletes its
run, and the next coordinator's sweep reclaims runs whose owner is positively gone — another boot,
an exited pid or a reused pid — never by age alone. Fixtures use `os.tmpdir()` or the run directory,
never a fixed shared path.

## Frontend tests

Find controls through accessible roles, names and labels where possible. Use stable hooks when
semantic queries cannot identify the target.

A locator identifies an element. It does not establish that the element works.

Exercise the interaction and assert its outcome. Check focus, selection, visibility and
accessibility state when they are part of the requirement.

Measure geometry only when it establishes a functional guarantee. For example, verify that a
selected tab is visible after navigation rather than asserting its width, the presence of a scroll
indicator or a particular scroll offset.

Use visual comparisons for cosmetic changes. Do not turn the current appearance into a permanent
test contract.

## Reviewing tests

When requesting or retaining a test, identify the regression it catches and why existing checks
would miss it.

When revisiting existing coverage:

- **Keep** checks that protect meaningful behavior.
- **Trim** incidental assertions and redundant cases.
- **Rewrite** brittle checks that protect a useful scenario.
- **Remove** checks that provide no independent protection.

Before removing duplicate coverage, identify the surviving test and confirm it catches the same
failure.

A passing test is not evidence that the behavior it claims to protect is actually covered.

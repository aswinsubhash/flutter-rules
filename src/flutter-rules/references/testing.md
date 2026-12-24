# Testing Rules

## Test Value

- Test observable behavior and user-facing outcomes, not implementation details.
- Before keeping a test, ask: “Could this fail if the real code were broken?”
- Avoid tests that only confirm Dart, Flutter, or standard-library behavior, or
  behavior that cannot fail unless the environment itself is broken.
- Use real business logic in unit tests. Mock external boundaries such as APIs,
  databases, and repositories only when isolation is necessary.
- Keep tests deterministic, focused, and easy to maintain.

### Prove every test can fail

- A new test, or a test whose assertions, setup, or exercised behavior changed,
  is complete only after it has been seen failing while the behavior it names is
  missing or broken, and passing once it is correct.
- A test that was only moved or renamed needs no new failure proof. Run it once
  after the move and confirm it passes.
- For a fix, run the test before applying the fix. For a test added to working
  code, break that behavior on purpose and confirm the test fails.
- Before breaking code on purpose, save a copy of the file outside the project
  tree. Restore from that copy, confirm the two are identical, then delete the
  copy. Never restore with `git checkout` or `git restore`, which can discard
  uncommitted work.
- Check that the assertion cannot pass by accident: values tied to the right
  widget, no match on blank or default output, no dependence on test order or
  on state cached by an earlier test.
- State in the final response how each of these tests was seen to fail.

## Native plugin flows

- When changing a native plugin wrapper, add focused tests for known, recoverable
  exception codes, unknown-error propagation with the original stack trace,
  cancellation, and errors from later stages of the flow that must not be
  misclassified as plugin outcomes. Cover cancellation returned by the plugin
  or thrown as an exception when either is part of its contract.
- Where OS prompts or Settings behavior matters, verify the flow on relevant
  devices or record that device check as unverified.

## Assertions

- Prefer expressive matchers over brittle literal comparisons when they convey
  intent, such as `isEmpty`, `startsWith`, `completion`, and `throwsA`.

## Organization and Naming

Test placement is mandatory. It is part of task completion, not an optional
style preference, and it must not be relaxed to restore coverage quickly.

Before editing, inspect `test/` to detect the existing feature and layer
organization and map every in-scope production file to its test path. A lone
scaffold such as `test/widget_test.dart`, an app-wide root smoke or integration
test, or flat legacy tests do not establish a feature-specific convention.
Existing naming and grouping conventions apply only when they are compatible
with these required paths:

| Production path | Required test path |
| --- | --- |
| `lib/features/<feature>/<layer>/<file>.dart` | `test/features/<feature>/<layer>/<file>_test.dart` |
| `lib/core/<layer>/<file>.dart` | `test/core/<layer>/<file>_test.dart` |
| `lib/<directory>/<file>.dart`, such as `lib/app/router/` | `test/<directory>/<file>_test.dart` |

`<layer>` may be a nested path such as `data/repositories` or
`presentation/bloc`; mirror every directory level.

- Never add a new test for code in a `lib/` subdirectory directly under `test/`.
- Reserve root-level test files for genuinely app-wide smoke or integration
  behavior.
- When creating, restoring, or modifying coverage in a flat legacy test, move
  that test into the required mirrored feature or core path as part of the task.
- When no compatible test organization exists, create the mirrored `lib/`
  structure under `test/`; do not infer a flat convention from scaffold files.
- A behavior test that spans multiple production files must remain under the
  nearest mirrored feature and layer directory. Give it a behavior-oriented
  filename there instead of placing it at the test root.
- Keep shared fixtures, fakes, and test helpers under `test/support/`. Keep
  end-to-end tests in the directory configured by the project's chosen tooling.
- Before finalizing, inspect every new or modified test path and verify that it
  maps to its production path under `test/`. If an intentional exception is
  necessary, document the reason in the final response.

For a login feature, the required paths include:

```text
test/core/storage/user_session_test.dart
test/features/login/data/repositories/login_repository_impl_test.dart
test/features/login/presentation/bloc/login_bloc_test.dart
test/features/login/presentation/pages/login_page_test.dart
```

- Follow the project's compatible naming style and use `group()` when it makes
  multiple related cases easier to navigate.
- Name each test after its observable behavior and expected outcome. A “should”
  style is acceptable when it matches the project, for example:

```dart
test('value should start at 0', () {
  expect(value, 0);
});
```

- Use one focused test file per substantial class or feature behavior.
- Use `setUp` for shared construction and `tearDown` for cleanup. The owning
  test must close Cubits, Blocs, streams, and controllers it creates manually.
  A Cubit or Bloc returned by `blocTest`'s `build` is automatically closed;
  do not reuse it across tests or close it again.

### Automated policy validation

Before finalizing any task that creates or modifies Dart tests, run this command
from the Flutter project root, resolving `<skill-root>` to the active Flutter
Rules skill directory:

```bash
node "<skill-root>/scripts/validate-test-policy.mjs" --project .
```

The validator checks staged, unstaged, and untracked Dart tests. When some of the
work is already committed, add `--base <ref>` with the branch or commit the work
started from; it then also checks every test changed since the merge-base with
that ref. Use repeated `--file <path>` arguments only when validating an explicit
file set outside the normal Git workflow. Fix every violation before completion.

Exit code 0 means that tests were validated and passed. Exit code 1 means
violations or an error. Exit code 2, with the message "nothing was validated" and
`"validated": false` in the `--json` output, means that no changed test was
found. When the task created or modified tests, run the validator again with
`--base` or `--file`.

The validator reads the syntax of one test file. It follows variables, `setUp`
callbacks, and named helper functions in that file. It does not follow code in
other files, functions stored in variables, or conditions. The rules also apply
where the validator cannot follow the code, so check those tests yourself.

A genuinely app-wide root test that imports code from a `lib/` subdirectory
requires an auditable exception with a concrete reason. Importing a file directly
under `lib/`, such as `main.dart`, does not:

```dart
// flutter-rules: allow-root-test -- app-wide smoke flow crosses feature boundaries
```

Do not use an exception to preserve a flat feature-test layout. Repeat every
exception and its reason in the final response.

## Test Types

- Use unit tests for pure logic, use cases, repositories, and value objects.
- Use widget tests for rendering, interaction, accessibility, and state-driven
  UI behavior.
- Use integration tests for critical flows that cross multiple real layers.
- For new or modified Cubit/Bloc transition tests, follow the mandatory
  `bloc_test` policy and exception rules in `references/state.md`.

### When to run what

- While editing, run only the test folders touched by the change.
- Run the full suite once before reporting the task done, as its own command,
  in the background when the tool supports it.

## Mocking

- Mock or fake external dependencies at the boundary of the unit under test;
  never mock the behavior being tested.
- When testing a Cubit, Bloc, or use case, mock its repository or service. When
  testing a repository, mock or fake its datasource, HTTP client, database, or
  storage dependency.
- A stubbed dependency should drive real production logic and an observable
  assertion; do not assert only that a mock returns its configured value.
- Use the project's selected mocking library. For Mocktail, register a custom
  fallback value in `setUpAll` only when that type is passed to an argument
  matcher such as `any()`; do not add fallback registration for other tools or
  when no matcher requires it.

## Widget Test Basics

- Pump widgets inside `MaterialApp` or the project's app root so directionality,
  media query, theme, and localization dependencies are available.
- Use `pump()` for a single frame and `pumpAndSettle()` only when animations or
  scheduled frames must complete.
- Prefer stable `Key` finders for localized or dynamic content; use text finders
  when the displayed copy itself is the behavior under test.
- Keep widget-test fixtures minimal. Prefer Flutter primitives unless a custom
  design-system component is the behavior under test.

### Layout and text-scale tests

- Use the app's own sizing setup (for example the same `ScreenUtilInit`
  arguments and theme font as the app root) and load the real font assets.
  Default test fonts and sizing can hide or invent overflows.
- Keep this setup in one shared helper under `test/support/` instead of
  repeating it per test file.
- Cover the narrowest supported width and a normal width, at text scales 1.0,
  1.3, 2.0 and 3.0. Add the longest supported translation, and system bold text
  when the code measures text itself.

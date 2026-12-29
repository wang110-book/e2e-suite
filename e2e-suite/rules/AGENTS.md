# Testing Rules (e2e-suite)

These rules apply when writing, modifying, or reviewing tests in any project using `e2e-suite`. Keep tests decoupled, meaningful, and resistant to refactoring.

1. **Test public behavior, not implementation**
   - Assert observable outputs: public API return values, error semantics, and persisted state.
   - Avoid asserting private internals, internal call order, or regex-matching business source code text.
   - Prefer semantic queries (e.g., roles/labels/text) over DOM structure or internal selectors.

2. **Keep tests decoupled and focused**
   - Map unit tests 1:1 to their target module and avoid importing unrelated modules or deep `internal/` / `private/` / `vendor/` paths.
   - Construct minimal, local fixtures per test instead of shared super-hubs that widen blast radius.

3. **No empty, tautological, or weakened tests**
   - Every test must include at least one real behavioral assertion; avoid empty tests, `assert.ok(true)` / `assert True`, and self-comparisons (`assert.equal(x, x)`).
   - Remove leftover focused tests (`.only`, `fit`, `fdescribe`) before finishing.
   - Never weaken, delete, or skip existing protected assertions to force a pass — fix the implementation instead, or ask the user to confirm requirement changes.

4. **Deduplicate before adding**
   - Search existing `tests/` before adding new test files.
   - Add tests only for genuinely new behavior, branches, or edge cases rather than duplicating existing coverage under a new name.

5. **Respect project linters**
   - If the project already configures `eslint-plugin-jest`, `@vitest/eslint-plugin`, `eslint-plugin-testing-library`, `oxlint`, or `ruff` (`PT` rules), treat them as primary linters and do not bypass them.

*Note: `e2e-suite` test hygiene and coupling hints are strictly advisory (they never alter hard gate `pass`/`block`/`unevaluated` verdicts). Set `TEST_GATE_HYGIENE=0` to disable them.*

## Target

- `scripts/demo.mjs`: seed the demo descriptor as an `eventName` key selector and bind the demo login-duration metric to `eventName = "login"`.

## Dependents (1)

- `justfile`: `just demo` invokes `scripts/demo.mjs seed` to create the out-of-box objects.

## Affected Stories

- No release-plan or epic capsule is present for the demo seeding contract.

## Test Coverage

- No focused automated test covers `scripts/demo.mjs` request bodies or rerun migration behavior.
- `apps/web/lib/db/definition-commands.test.ts` covers index-binding validation and persistence.
- `apps/web/lib/engine/snapshot-store.test.ts` covers bound association serialization to the engine snapshot.
- Gap: the demo seed must be exercised against the running control plane and its persisted descriptor/definition inspected.

## Risk: Low

The change is isolated to demo object creation and uses the existing selector and index-binding API contracts; `just demo` is its only caller.

## Recommended action

Use the existing key-selector and association-binding representations, migrate the prior demo shape on rerun, and verify through the live control-plane API.

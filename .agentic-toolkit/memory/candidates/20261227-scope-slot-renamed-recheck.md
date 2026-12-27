---
about: "createReporter still fills detected keys into the realm Resource, but the slot is vipengele:scope:resource in scope/resource.ts"
saw:
  - source/core/packages/observability/src/errors/reporter.ts
  - source/core/packages/common/src/scope/resource.ts
targets: create-reporter-writes-detected-keys-into-the-realm-resource
verdict: now-false
---

The behaviour holds (`reporter.ts:66-79`, called at `:116`). The note's test-reset pointer is false:
`scope/root.ts` and `Symbol.for("vipengele:scope:attributes")` are gone. The Resource is a flat frozen
object under `Symbol.for("vipengele:scope:resource")` (`scope/resource.ts:53`);
`errors/context.test-support.ts:34` deletes that slot. There is no Scope tree, so the linked
`scope-root-defaults-to-unknown-resource` and `breadcrumb-trail-belongs-to-the-nearest-child-of-root`
likely need review (not opened).

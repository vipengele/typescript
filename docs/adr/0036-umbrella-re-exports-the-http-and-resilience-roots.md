# The umbrella re-exports the roots of the http and resilience packages, named and unaliased

`@vipengele/ts` re-exports `@vipengele/ts-core-http` and `@vipengele/ts-core-resilience` from their
package roots, so an application that depends on the umbrella builds a client, writes a filter and
configures a resilience registry without a second dependency. Resilience comes with http because
http's public signatures name its types (`ResilienceRegistry`, `Policy`, `CircuitState`).

## Decisions

1. **"Root" means every name on the package root.** That includes each error class, its code
   constant and its guard (`HttpStatusError`, `isHttpStatusError`, `CircuitOpenError`, …), which the
   roots already export alongside their `./errors` sub-paths. The umbrella exports the same value
   as the package, so `isCircuitOpenError` from either place is one function.

2. **Sub-paths stay on the packages.** `./logging` needs the optional `@vipengele/ts-core-observability`
   peer, which the umbrella does not depend on, and `./response-cache` is opt-in surface. A consumer
   imports both from `@vipengele/ts-core-http`.

3. **Names are re-exported individually and unaliased.** The umbrella's convention is an explicit
   list, so a name is public because someone wrote it down. The cost is a flat namespace in which
   `filter`, `Filter`, `Next`, `Order`, `compose`, `Policy`, `Outcome`, `Listenable`, `Unsubscribe`
   and `ExecuteOptions` sit beside `composePolicies` and `RedactionPolicy`; no name collides today.
   *Rejected: prefixing the generic names, which makes the umbrella's names differ from the
   package's and breaks copying an example between them.*

4. **No completeness check.** A name added to either root is not exported by the umbrella until it
   is listed in `index.ts`. `index.test.ts` asserts that every value the roots export today is the
   umbrella's own export, so a removed or renamed name fails, and an addition does not.
   *Rejected: `export *`, which exports whatever a later release adds to a root, including names
   the umbrella's tests never see.*

5. **The umbrella pins both packages exactly and links them locally (ADR-0009).** `@vipengele/ts-core-resilience`
   has been published since v0.2.1, but `@vipengele/ts-core-http` has no npm release, so the first
   release that includes the umbrella change needs a one-time manual publish of it before a trusted
   publisher can be enrolled.

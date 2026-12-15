import type { Listenable } from "@vipengele/ts-core-resilience";

/** A {@link Listenable} and the `emit` that feeds it. */
export type Emitter<E> = { readonly listenable: Listenable<E>; emit(event: E): void };

/**
 * Each `on` call is its own subscription, and `emit` walks a snapshot. A throwing listener is
 * swallowed and never stops the listeners after it, so the code that emits always completes.
 */
export function createEmitter<E>(): Emitter<E> {
  let listeners: ReadonlyArray<{ readonly listener: (event: E) => void }> = [];
  return {
    listenable: {
      on(listener) {
        const subscription = { listener };
        listeners = [...listeners, subscription];
        return () => {
          listeners = listeners.filter((s) => s !== subscription);
        };
      },
    },
    emit(event) {
      for (const { listener } of listeners) {
        try {
          listener(event);
        } catch {
          // A listener's failure must not reach the emitting code or the listeners after it.
        }
      }
    },
  };
}

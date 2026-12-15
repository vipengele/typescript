import { describe, expect, it } from "vitest";
import { createEmitter } from "./emitter";

describe("createEmitter", () => {
  it("delivers an event to every subscription", () => {
    const emitter = createEmitter<number>();
    const a: number[] = [];
    const b: number[] = [];
    emitter.listenable.on((e) => a.push(e));
    emitter.listenable.on((e) => b.push(e));
    emitter.emit(1);
    expect([a, b]).toEqual([[1], [1]]);
  });

  it("stops delivering to an unsubscribed listener only", () => {
    const emitter = createEmitter<number>();
    const a: number[] = [];
    const b: number[] = [];
    const off = emitter.listenable.on((e) => a.push(e));
    emitter.listenable.on((e) => b.push(e));
    off();
    emitter.emit(1);
    expect([a, b]).toEqual([[], [1]]);
  });

  it("keeps delivering after a listener throws", () => {
    const emitter = createEmitter<number>();
    const seen: number[] = [];
    emitter.listenable.on(() => {
      throw new Error("boom");
    });
    emitter.listenable.on((e) => seen.push(e));
    expect(() => emitter.emit(1)).not.toThrow();
    expect(seen).toEqual([1]);
  });
});

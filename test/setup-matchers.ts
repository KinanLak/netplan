import { expect } from "bun:test";

// Like the Convex backend, convex-test never lets a transaction's clock go
// back: each commit pushes the next transaction at least a millisecond past
// it, even while a test holds the system clock still. A time a function wrote
// is therefore the frozen instant or a few milliseconds after it.
const DRIFT_MS = 1_000;

expect.extend({
  toBeJustAfter(received: unknown, at: number) {
    const pass =
      typeof received === "number" &&
      received >= at &&
      received < at + DRIFT_MS;
    return {
      pass,
      message: () =>
        `expected ${String(received)} ${pass ? "not " : ""}to be at or just after ${at}`,
    };
  },
});

declare module "bun:test" {
  interface AsymmetricMatchers {
    toBeJustAfter(at: number): void;
  }
  interface Matchers<T> {
    toBeJustAfter(at: number): T;
  }
}

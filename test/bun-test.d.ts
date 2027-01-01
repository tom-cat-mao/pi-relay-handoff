/**
 * Minimal, strictly-typed `bun:test` module declarations for local `tsc --noEmit`.
 * Avoids pulling `@types/bun` global fetch/Bun overrides (which conflict with Node 22 types
 * and third-party `.d.ts` when `skipLibCheck: false`). Runtime is Bun's real `bun:test`.
 */
declare module "bun:test" {
  type TestFn = () => void | Promise<void>;

  interface Matchers<T> {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toStrictEqual?(expected: unknown): void;
    toContain(expected: unknown): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeDefined(): void;
    toBeUndefined(): void;
    toBeNull(): void;
    rejects: Matchers<unknown>;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeInstanceOf(expected: new (...args: never[]) => unknown): void;
    toMatch(expected: string | RegExp): void;
    toHaveLength(expected: number): void;
    toThrow(expected?: string | RegExp): void;
    not: Matchers<T>;
  }

  export function describe(name: string, fn: () => void): void;
  export function test(name: string, fn: TestFn, timeout?: number): void;
  export const it: typeof test;
  export function beforeEach(fn: TestFn): void;
  export function afterEach(fn: TestFn): void;
  export function beforeAll(fn: TestFn): void;
  export function afterAll(fn: TestFn): void;
  export function expect<T = unknown>(actual: T): Matchers<T>;
}

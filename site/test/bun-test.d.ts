declare module "bun:test" {
  type Fn = () => void | Promise<void>;
  interface Matchers<T> {
    readonly not: Matchers<T>;
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toHaveLength(expected: number): void;
    toHaveProperty(key: string): void;
    toBeLessThanOrEqual(expected: number): void;
    toBeGreaterThan(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeNull(): void;
    toBeTruthy(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toMatch(expected: RegExp | string): void;
    toThrow(expected?: RegExp | string): void;
  }
  export function describe(name: string, fn: Fn): void;
  export function it(name: string, fn: Fn, timeout?: number): void;
  export function beforeEach(fn: Fn): void;
  export function afterEach(fn: Fn): void;
  export function afterAll(fn: Fn): void;
  export function expect<T>(value: T): Matchers<T>;
  export const mock: {
    module(specifier: string, factory: () => unknown): void;
  };
}

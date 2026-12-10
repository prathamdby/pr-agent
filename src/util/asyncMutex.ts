export type AsyncMutex = {
  readonly run: <T>(fn: () => Promise<T>) => Promise<T>;
};

export function createAsyncMutex(): AsyncMutex {
  let tail = Promise.resolve();
  return {
    run: <T>(fn: () => Promise<T>) => {
      const previous = tail;
      let release: (() => void) | undefined;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      return previous.then(fn).finally(() => {
        release?.();
      });
    },
  };
}

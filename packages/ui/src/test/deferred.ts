export type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason: Error) => void;
};

/** A promise the test settles itself, to check what happens while work is in progress. */
export function deferred(): Deferred {
  let resolve: () => void = () => {};
  let reject: (reason: Error) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

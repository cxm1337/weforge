// Some browsers support AbortController but lack AbortSignal.any or timeout.
// Use a separate signal so a deadline never cancels the owning view or a retry.
// Dispose only after reading the body, since it may stall after headers arrive.
export function requestTimeout(ms: number, parent?: AbortSignal) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, ms);
  if (parent?.aborted) cancel();
  else parent?.addEventListener("abort", cancel, { once: true });

  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", cancel);
    },
  };
}

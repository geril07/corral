import { useLayoutEffect } from "react";
import { expect, test, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { useAttempt } from "./use-attempt.ts";

test("same-tick submits run once; reset clears a refusal and a closed form cannot resubmit", async () => {
  let attempt: ReturnType<typeof useAttempt>;
  function Form() {
    const state = useAttempt();
    useLayoutEffect(() => {
      attempt = state;
    });
    return <output>{state.message ?? state.status}</output>;
  }
  const screen = await render(<Form />);
  const pending = Promise.withResolvers<void>();
  const submit = vi.fn<() => Promise<void>>(() => pending.promise);
  const first = attempt!.run(submit);
  void attempt!.run(submit);
  await expect.element(screen.getByText("pending")).toBeVisible();
  expect(submit).toHaveBeenCalledTimes(1);
  pending.reject(new Error("Refused"));
  await first;
  await expect.element(screen.getByText("Refused")).toBeVisible();
  attempt!.reset();
  await expect.element(screen.getByText("idle")).toBeVisible();
  const late = Promise.withResolvers<void>();
  const retry = attempt!.run(() => late.promise);
  await screen.unmount();
  late.reject(new Error("Late"));
  await retry;
  await attempt!.run(submit);
  expect(submit).toHaveBeenCalledTimes(1);
});

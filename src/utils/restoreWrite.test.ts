// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { restoreWrite } from "./restoreWrite";

const rateLimit = "Core HTTP 429 [RATE_LIMITED] retryable=true retryAfterSec=2";

afterEach(() => vi.useRealTimers());

it("waits for Core's retry interval and checks the target before repeating the rejected write", async () => {
  vi.useFakeTimers();
  const write = vi.fn().mockRejectedValueOnce(rateLimit).mockResolvedValue(42);
  const check = vi.fn();
  const result = restoreWrite(write, check);
  await vi.advanceTimersByTimeAsync(1999);
  expect(write).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toBe(42);
  expect(check.mock.calls).toEqual([[false], [true]]);
});

it("stops on instance or version change during a quota wait", async () => {
  vi.useFakeTimers();
  const write = vi.fn().mockRejectedValue(new Error(rateLimit));
  const check = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("changed"));
  const outcome = expect(restoreWrite(write, check)).rejects.toThrow("changed");
  await vi.runAllTimersAsync();
  await outcome;
  expect(write).toHaveBeenCalledOnce();
});

it("does not replay ambiguous failures and bounds the number of quota retries", async () => {
  for (const failure of [
    "timeout", "[VERSION_CONFLICT] changed", "HTTP 429", rateLimit + "0",
    rateLimit.replace("true", "false"), "[UNKNOWN] " + rateLimit,
  ]) {
    const write = vi.fn().mockRejectedValue(failure);
    await expect(restoreWrite(write, () => {})).rejects.toBe(failure);
    expect(write).toHaveBeenCalledOnce();
  }
  vi.useFakeTimers();
  const write = vi.fn().mockRejectedValue(rateLimit);
  const outcome = expect(restoreWrite(write, () => {})).rejects.toBe(rateLimit);
  await vi.runAllTimersAsync();
  await outcome;
  expect(write).toHaveBeenCalledTimes(3);
});

// Only the native client's explicit marker means Core refused a write before
// dispatch. A timeout or any other error may have committed, so never replay it.
const limited = /^Core HTTP 429 \[RATE_LIMITED\] retryable=true retryAfterSec=([1-5])$/;

export async function restoreWrite<T>(
  write: () => Promise<T>,
  ensureTarget: (retry: boolean) => void | Promise<void>,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    await ensureTarget(retry > 0);
    try {
      return await write();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const match = limited.exec(message);
      if (!match || retry >= 2) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, Number(match[1]) * 1000));
    }
  }
}

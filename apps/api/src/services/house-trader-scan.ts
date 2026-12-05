import type { Account } from "./house-trader-store.js";

type Counts = { read: number; queued: number; missingEvidence: number };
export async function scanHouseSignals(
  a: Account,
  at: number,
  poll: () => Promise<Counts>,
) {
  const empty = { read: 0, queued: 0, missingEvidence: 0 };
  const previous = Date.parse(String(a.worker_status.lastSignalScanAt ?? ""));
  if (
    !a.active ||
    !a.settings ||
    (a.worker_status.scanRevision === a.revision &&
      Number.isFinite(previous) &&
      at - previous < a.settings.signalScanMinutes * 60_000 &&
      a.worker_status.scanBacklog !== true)
  )
    return {
      signals: empty,
      signalScanStatus: "not_due",
      scannedSignals: false,
    };
  try {
    const signals = await poll();
    return {
      signals,
      scannedSignals: true,
      signalScanStatus: "ok",
      lastSignalScanAt: new Date(at).toISOString(),
      scanRevision: a.revision,
      scanBacklog: signals.read === 32,
    };
  } catch {
    // The scan transaction rolls back. Retry next tick without stopping manual actions.
    return {
      signals: empty,
      scannedSignals: false,
      signalScanStatus: "failed",
    };
  }
}

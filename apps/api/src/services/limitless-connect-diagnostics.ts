export type LimitlessPartnerConnectStage =
  | "partner_lock"
  | "profile_verification"
  | "partner_registration"
  | "profile_recovery"
  | "profile_persistence";

type ConnectStage =
  | LimitlessPartnerConnectStage
  | "wallet_resolution"
  | "authorization_validation"
  | "privy_personal_sign";

type ConnectStageObserver = (stage: ConnectStage) => void;

class ObservedConnectFailure extends Error {
  constructor(
    readonly stage: ConnectStage,
    readonly partnerDispatch: "not_sent" | "possible",
    cause: unknown,
  ) {
    super("Embedded Limitless Connect failed", { cause });
  }
}

/**
 * Track the leader's dispatch boundary, not the HTTP handler's. A handler
 * joining a singleflight must see the leader's evidence; failure to acquire
 * a lease says nothing about whether an existing request was sent.
 */
export async function observeEmbeddedLimitlessConnect<T>(
  logStage: ConnectStageObserver,
  run: (observe: ConnectStageObserver) => Promise<T>,
): Promise<T> {
  let stage: ConnectStage = "wallet_resolution";
  let partnerDispatch: "not_sent" | "possible" = "not_sent";
  try {
    return await run((next) => {
      stage = next;
      if (next === "partner_registration") partnerDispatch = "possible";
      logStage(next);
    });
  } catch (error) {
    throw new ObservedConnectFailure(stage, partnerDispatch, error);
  }
}

function httpStatus(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : undefined;
}

export function embeddedLimitlessConnectFailure(error: unknown) {
  const observed = error instanceof ObservedConnectFailure ? error : null;
  const source = observed ? observed.cause : error;
  const details =
    source !== null && typeof source === "object"
      ? (source as {
          responseStatus?: unknown;
          upstreamStatus?: unknown;
          responsePayload?: Record<string, unknown>;
        })
      : {};
  const responseStatus = httpStatus(details.responseStatus);
  const status = responseStatus && responseStatus >= 400 ? responseStatus : 500;
  const partnerDispatch = observed?.partnerDispatch ?? "unknown";
  const upstreamStatus = httpStatus(details.upstreamStatus);
  return {
    status,
    diagnostics: {
      stage: observed?.stage ?? "single_flight",
      partnerDispatch,
      upstreamStatus,
      status,
    },
    body:
      partnerDispatch === "not_sent"
        ? {
            error:
              "No new registration request was sent to Limitless. Review and try again.",
            code: "limitless_connect_not_dispatched",
            nonDispatchProven: true as const,
          }
        : {
            // Preserve existing explicit partner error responses and the
            // shared singleflight in-progress code; do not expose raw errors.
            error:
              responseStatus !== undefined && source instanceof Error
                ? source.message
                : "Limitless connection could not be verified. Check its status.",
            ...details.responsePayload,
          },
  };
}

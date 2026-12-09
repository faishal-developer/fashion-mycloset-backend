export const MACHINE_AUTH_HEADERS = {
  TOKEN: 'x-machine-token',
  TIMESTAMP: 'x-machine-timestamp',
  SIGNATURE: 'x-machine-signature',
} as const;

/** Allowed replay time window tolerance: 60 seconds (API Spec § 14.3) */
export const MACHINE_AUTH_DRIFT_WINDOW_MS = 60_000;

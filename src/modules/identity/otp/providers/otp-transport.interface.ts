import type { OtpTransportRequest, OtpTransportResult } from '../otp.types.js';

export const OTP_TRANSPORT_PROVIDER = 'OTP_TRANSPORT_PROVIDER';

export interface OtpTransportProvider {
  /**
   * Dispatches an OTP message with mandatory provider idempotency key.
   */
  sendOtp(request: OtpTransportRequest): Promise<OtpTransportResult>;
}

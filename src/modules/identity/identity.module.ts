import { Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { OperationsModule } from '../operations/operations.module.js';
import { OutboxHandlerRegistry } from '../operations/outbox/outbox-handler.registry.js';
import { StaffAuthGuard } from './guards/staff-auth.guard.js';
import { CustomerAuthGuard } from './guards/customer-auth.guard.js';
import { IdentitySeedService } from './identity-seed.service.js';
import { LastOwnerService } from './last-owner.service.js';
import { OwnerBootstrapService } from './owner-bootstrap.service.js';
import { PermissionEvaluatorService } from './permission-evaluator.service.js';
import { CsrfService } from './csrf/csrf.service.js';
import { CsrfController } from './csrf/csrf.controller.js';
import { AuthController } from './auth.controller.js';
import { DurableThrottlerService } from './throttling/durable-throttler.service.js';
import { DurableThrottlerGuard } from './throttling/durable-throttler.guard.js';
import { PasswordHasherService } from './password/password-hasher.service.js';
import { TokenService } from './token/token.service.js';
import { AuthSessionService } from './session/auth-session.service.js';
import { PasswordLoginService } from './login/password-login.service.js';
import { OtpCryptoService } from './otp/otp-crypto.service.js';
import { MockSandboxOtpProvider } from './otp/providers/mock-sandbox-otp.provider.js';
import { SmsOtpProvider } from './otp/providers/sms-otp.provider.js';
import { EmailOtpProvider } from './otp/providers/email-otp.provider.js';
import { OtpDeliveryService } from './otp/otp-delivery.service.js';
import { OtpOutboxHandler } from './otp/otp-outbox.handler.js';
import { CustomerRegistrationService } from './registration/customer-registration.service.js';
import { PasswordResetService } from './password-reset/password-reset.service.js';
import { CustomerProfileService } from './customer-profile/customer-profile.service.js';
import { CustomerProfileController } from './customer-profile/customer-profile.controller.js';
import { AdminCustomerService } from './admin-customer/admin-customer.service.js';
import { AdminCustomerController } from './admin-customer/admin-customer.controller.js';
import { CustomerAddressService } from './customer-address/customer-address.service.js';
import { CustomerAddressController } from './customer-address/customer-address.controller.js';
import { CustomerWishlistService } from './customer-wishlist/customer-wishlist.service.js';
import { CustomerWishlistController } from './customer-wishlist/customer-wishlist.controller.js';
import { AdminStaffService } from './admin-staff/admin-staff.service.js';
import { AdminStaffController } from './admin-staff/admin-staff.controller.js';

@Module({
  imports: [PlatformModule, forwardRef(() => OperationsModule)],
  controllers: [
    CsrfController,
    AuthController,
    CustomerProfileController,
    AdminCustomerController,
    CustomerAddressController,
    CustomerWishlistController,
    AdminStaffController,
  ],
  providers: [
    IdentitySeedService,
    OwnerBootstrapService,
    PermissionEvaluatorService,
    LastOwnerService,
    StaffAuthGuard,
    CustomerAuthGuard,
    CsrfService,
    DurableThrottlerService,
    DurableThrottlerGuard,
    PasswordHasherService,
    TokenService,
    AuthSessionService,
    PasswordLoginService,
    OtpCryptoService,
    MockSandboxOtpProvider,
    SmsOtpProvider,
    EmailOtpProvider,
    OtpDeliveryService,
    OtpOutboxHandler,
    CustomerRegistrationService,
    PasswordResetService,
    CustomerProfileService,
    AdminCustomerService,
    CustomerAddressService,
    CustomerWishlistService,
    AdminStaffService,
  ],
  exports: [
    IdentitySeedService,
    OwnerBootstrapService,
    PermissionEvaluatorService,
    LastOwnerService,
    StaffAuthGuard,
    CustomerAuthGuard,
    CsrfService,
    DurableThrottlerService,
    DurableThrottlerGuard,
    PasswordHasherService,
    TokenService,
    AuthSessionService,
    PasswordLoginService,
    CustomerRegistrationService,
    PasswordResetService,
    CustomerProfileService,
    AdminCustomerService,
    CustomerAddressService,
    CustomerWishlistService,
    AdminStaffService,
    OtpCryptoService,
    MockSandboxOtpProvider,
    SmsOtpProvider,
    EmailOtpProvider,
    OtpDeliveryService,
    OtpOutboxHandler,
  ],
})
export class IdentityModule implements OnModuleInit {
  constructor(
    private readonly handlerRegistry: OutboxHandlerRegistry,
    private readonly otpOutboxHandler: OtpOutboxHandler,
  ) {}

  onModuleInit(): void {
    this.handlerRegistry.register('notification.otp', this.otpOutboxHandler);
  }
}

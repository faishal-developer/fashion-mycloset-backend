import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { DomainException } from '../../platform/errors/domain-exception.js';
import {
  getAuthTokenFromCookies,
  parseCookies,
} from '../../platform/http/cookie.util.js';
import { TokenService } from '../token/token.service.js';
import {
  AuthSessionService,
  type ValidatedAuthContext,
} from '../session/auth-session.service.js';
import type { AccessJwtClaims } from '../token/token.types.js';

export interface AuthenticatedCustomerRequest extends FastifyRequest {
  user: ValidatedAuthContext['user'];
  session: ValidatedAuthContext['session'];
  authContext: ValidatedAuthContext;
}

@Injectable()
export class CustomerAuthGuard implements CanActivate {
  constructor(
    private readonly tokenService: TokenService,
    private readonly authSessionService: AuthSessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<AuthenticatedCustomerRequest>();

    // 1. Extract customer access token from HttpOnly cookie or Bearer header
    const cookieHeader = request.headers.cookie;
    const cookies = parseCookies(cookieHeader);
    const token =
      getAuthTokenFromCookies(cookies, 'customer', 'access') ??
      this.extractBearerToken(request);

    if (!token) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Active customer authentication required',
      });
    }

    // 2. Cryptographic signature and claim verification (HS256)
    const claims = this.tokenService.verifyToken<AccessJwtClaims>(
      token,
      'customer',
      'access',
    );

    // 3. Live database session and user state validation
    const authContext =
      await this.authSessionService.validateAccessSession(claims);

    // 4. Attach verified customer context to request
    request.user = authContext.user;
    request.session = authContext.session;
    request.authContext = authContext;

    return true;
  }

  private extractBearerToken(req: FastifyRequest): string | undefined {
    const raw = req.headers.authorization;
    if (typeof raw === 'string' && raw.startsWith('Bearer ')) {
      return raw.slice(7).trim();
    }
    return undefined;
  }
}

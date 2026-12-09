import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { DomainException } from '../../platform/errors/domain-exception.js';
import {
  getAuthTokenFromCookies,
  parseCookies,
} from '../../platform/http/cookie.util.js';
import {
  GOVERNANCE_METADATA_KEY,
  PERMISSIONS_METADATA_KEY,
} from '../decorators/require-permissions.decorator.js';
import type { EffectiveStaffAuthority } from '../identity.types.js';
import { PermissionEvaluatorService } from '../permission-evaluator.service.js';
import { TokenService } from '../token/token.service.js';
import {
  AuthSessionService,
  type ValidatedAuthContext,
} from '../session/auth-session.service.js';
import type { AccessJwtClaims } from '../token/token.types.js';

export interface AuthenticatedStaffRequest extends FastifyRequest {
  staffId?: string;
  staffAuthority?: EffectiveStaffAuthority;
  user?: ValidatedAuthContext['user'];
  session?: ValidatedAuthContext['session'];
  authContext?: ValidatedAuthContext;
}

@Injectable()
export class StaffAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly permissionEvaluator: PermissionEvaluatorService,
    private readonly tokenService: TokenService,
    private readonly authSessionService: AuthSessionService,
  ) { }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isGovernanceRequired = this.reflector.getAllAndOverride<boolean>(
      GOVERNANCE_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );

    const requiredPermissions =
      this.reflector.getAllAndOverride<string[]>(PERMISSIONS_METADATA_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];

    const request = context.switchToHttp().getRequest<AuthenticatedStaffRequest>();

    // 1. Extract staff access token from HttpOnly cookie or Bearer header
    const cookieHeader = request.headers.cookie;
    const cookies = parseCookies(cookieHeader);
    const token =
      getAuthTokenFromCookies(cookies, 'staff', 'access') ??
      this.extractBearerToken(request);

    let staffId: string | undefined;

    if (token) {
      // 2. Cryptographic signature and claim verification (HS256)
      const claims = this.tokenService.verifyToken<AccessJwtClaims>(
        token,
        'staff',
        'access',
      );

      // 3. Live database session, user status, and staff profile validation
      const authContext = await this.authSessionService.validateAccessSession(claims);

      staffId = authContext.staff?.id;
      request.staffId = staffId;
      request.user = authContext.user;
      request.session = authContext.session;
      request.authContext = authContext;
    } else if (process.env.NODE_ENV === 'test') {
      // Internal automated test header fallback strictly for Vitest integration tests
      const rawHeader = request.headers['x-staff-id'];
      staffId =
        request.staffId ?? (typeof rawHeader === 'string' ? rawHeader : undefined);
    }

    if (!staffId) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Active staff authentication required',
      });
    }

    request.staffId = staffId;

    // 4. Evaluate live authority from PostgreSQL / revision cache
    const authority = await this.permissionEvaluator.evaluateAuthority(staffId);
    request.staffAuthority = authority;

    // 5. Check Super Admin governance requirement (Access code 'O')
    if (isGovernanceRequired && !authority.isGovernance) {
      throw new DomainException('PERMISSION_DENIED', {
        message: 'Super Admin governance authority required',
      });
    }

    // 6. Check individual named permissions (Access code 'S:module.action')
    if (requiredPermissions.length > 0) {
      const hasAll = authority.hasAllPermissions(...requiredPermissions);
      if (!hasAll) {
        throw new DomainException('PERMISSION_DENIED', {
          message: `Insufficient staff permissions: required [${requiredPermissions.join(', ')}]`,
        });
      }
    }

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

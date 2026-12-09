export type AuthAudience = 'customer' | 'staff';
export type TokenType = 'access' | 'refresh';

export interface BaseJwtClaims {
  readonly iss: string;
  readonly aud: AuthAudience;
  readonly type: TokenType;
  readonly sub: string; // user UUID
  readonly sid: string; // session UUID
  readonly jti: string; // token UUID
  readonly iat: number; // issued at (epoch seconds)
  readonly exp: number; // expires at (epoch seconds)
  readonly rev: number; // user auth_revision
}

export interface AccessJwtClaims extends BaseJwtClaims {
  readonly type: 'access';
  readonly staff_id?: string;
  readonly perm_rev?: number;
}

export interface RefreshJwtClaims extends BaseJwtClaims {
  readonly type: 'refresh';
}

export interface TokenPair {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
  readonly sessionId: string;
  readonly jti: string;
}

export interface TokenConfig {
  readonly issuer: string;
  readonly signingKey: string;
  readonly verificationKeys: readonly string[];
  readonly accessTtlSeconds: number;
  readonly customerRefreshTtlSeconds: number;
  readonly staffRefreshTtlSeconds: number;
  readonly clockSkewSeconds: number;
}

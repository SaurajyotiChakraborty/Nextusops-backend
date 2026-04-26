import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { passportJwtSecret } from 'jwks-rsa';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';

export interface JwtPayload {
  sub: string; // Clerk user ID
  email?: string;
  name?: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private prisma: PrismaService,
  ) {
    // Clerk Issuer URL
    const issuer = 'https://united-oyster-17.clerk.accounts.dev';

    super({
      secretOrKeyProvider: passportJwtSecret({
        cache: true,
        rateLimit: true,
        jwksRequestsPerMinute: 10, // Increased
        jwksUri: `${issuer}/.well-known/jwks.json`,
      }),
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      issuer: issuer,
      algorithms: ['RS256'],
      ignoreExpiration: false,
    });
  }

  // Helper to log errors before Passport returns 401
  authenticate(req: any, options: any) {
    return super.authenticate(req, options);
  }

  async validate(payload: JwtPayload) {
    if (!payload) {
      console.error('[JWT] No payload found in token');
      throw new UnauthorizedException('Invalid token payload');
    }

    try {
      // console.log(`[JWT] Validating payload for sub: ${payload.sub}`);
      // Sync user from token
      const user = await this.prisma.user.upsert({
        where: { clerkId: payload.sub },
        update: {
          email: payload.email, // Update email if changed
        },
        create: {
          clerkId: payload.sub,
          email: payload.email || `user_${payload.sub}@example.com`, // Fallback if email missing
          name: payload.name || 'New User',
        },
      });

      console.log(`[JWT] User authenticated: ${user.id} (${user.email})`);
      return user;
    } catch (error) {
      console.error('[JWT] Validation error:', error);
      throw new UnauthorizedException('Failed to validate user');
    }
  }
}

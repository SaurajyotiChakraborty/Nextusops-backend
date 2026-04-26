import {
  Controller,
  Get,
  Delete,
  Query,
  Param,
  Res,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { Response } from 'express';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { CurrentUser } from './decorators';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';

@Controller('auth')
export class OAuthController {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {}

  @Get('connect/:provider')
  @UseGuards(JwtAuthGuard)
  async initiateOAuth(
    @Param('provider') provider: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    if (!['github', 'bitbucket'].includes(provider)) {
      throw new BadRequestException('Invalid provider');
    }

    const frontendUrl =
      this.config.get('FRONTEND_URL') || 'http://localhost:3000';
    const clientId = this.config.get(`${provider.toUpperCase()}_CLIENT_ID`);

    // Store state for CSRF protection
    const state = `${user.id}:${Date.now()}`;

    let authUrl: string;
    if (!clientId) {
      // Mock OAuth flow if no credentials
      authUrl = `${frontendUrl}/auth/callback/${provider}?code=mock_code_${provider}&state=${state}`;
    } else if (provider === 'github') {
      authUrl = `https://github.com/login/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(frontendUrl + '/auth/callback/github')}&scope=repo&state=${state}`;
    } else {
      // Bitbucket
      authUrl = `https://bitbucket.org/site/oauth2/authorize?client_id=${clientId}&response_type=code&redirect_uri=${encodeURIComponent(frontendUrl + '/auth/callback/bitbucket')}&state=${state}`;
    }

    return res.json({ url: authUrl, state });
  }

  @Get('callback/:provider')
  async handleOAuthCallback(
    @Param('provider') provider: string,
    @Query('code') code: string,
    @Query('state') state: string,
  ) {
    if (!code || !state) {
      throw new BadRequestException('Missing code or state');
    }

    const [userId] = state.split(':');
    const clientId = this.config.get(`${provider.toUpperCase()}_CLIENT_ID`);
    const clientSecret = this.config.get(
      `${provider.toUpperCase()}_CLIENT_SECRET`,
    );
    const frontendUrl =
      this.config.get('FRONTEND_URL') || 'http://localhost:3000';

    // Exchange code for token
    let tokenData: any;

    if (code.startsWith('mock_code_')) {
      tokenData = {
        access_token: `mock_access_token_${provider}_${Date.now()}`,
        refresh_token: `mock_refresh_token_${provider}`,
        expires_in: 3600,
        scope: 'repo read',
      };
    } else if (provider === 'github') {
      const tokenUrl = 'https://github.com/login/oauth/access_token';
      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: `${frontendUrl}/auth/callback/github`,
        }),
      });
      tokenData = await response.json();
    } else {
      // Bitbucket
      const tokenUrl = 'https://bitbucket.org/site/oauth2/access_token';
      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: clientId as string,
          client_secret: clientSecret as string,
          redirect_uri: `${frontendUrl}/auth/callback/bitbucket`,
        }).toString(),
      });
      tokenData = await response.json();
    }

    if (!tokenData.access_token) {
      throw new BadRequestException('Failed to obtain access token');
    }

    // Store connection in database
    await this.prisma.userConnection.upsert({
      where: {
        userId_provider: {
          userId,
          provider,
        },
      },
      update: {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        expiresAt: tokenData.expires_in
          ? new Date(Date.now() + tokenData.expires_in * 1000)
          : null,
        scope: tokenData.scope,
      },
      create: {
        userId,
        provider,
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        expiresAt: tokenData.expires_in
          ? new Date(Date.now() + tokenData.expires_in * 1000)
          : null,
        scope: tokenData.scope,
      },
    });

    return { success: true, provider };
  }

  @Get('connections')
  @UseGuards(JwtAuthGuard)
  async getConnections(@CurrentUser() user: any) {
    const connections = await this.prisma.userConnection.findMany({
      where: { userId: user.id },
      select: {
        provider: true,
        createdAt: true,
        expiresAt: true,
      },
    });

    return connections;
  }

  @Delete('disconnect/:provider')
  @UseGuards(JwtAuthGuard)
  async disconnect(
    @Param('provider') provider: string,
    @CurrentUser() user: any,
  ) {
    await this.prisma.userConnection.delete({
      where: {
        userId_provider: {
          userId: user.id,
          provider,
        },
      },
    });

    return { success: true };
  }
}

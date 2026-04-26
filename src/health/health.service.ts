import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class HealthService {
  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
  ) {}

  async check() {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: process.env.NODE_ENV || 'development',
    };
  }

  async checkDatabase() {
    try {
      // Simple query to check database connectivity
      await this.prisma.$queryRaw`SELECT 1`;

      // Get database URL (masked for security)
      const dbUrl = this.configService.get('DATABASE_URL');
      const maskedUrl = dbUrl
        ? dbUrl.substring(0, 20) + '...' + dbUrl.substring(dbUrl.length - 10)
        : 'not configured';

      return {
        status: 'ok',
        database: 'connected',
        databaseUrl: maskedUrl, // Shows partial URL to confirm it's configured
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      return {
        status: 'error',
        database: 'disconnected',
        error: error.message,
        databaseUrl: this.configService.get('DATABASE_URL')
          ? 'configured but unreachable'
          : 'not configured',
        timestamp: new Date().toISOString(),
      };
    }
  }
}

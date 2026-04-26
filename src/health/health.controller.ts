import { Controller, Get } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { HealthService } from './health.service.js';
import { Public } from '../auth/decorators/index.js';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private healthService: HealthService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Health check endpoint' })
  async check() {
    return this.healthService.check();
  }

  @Public()
  @Get('db')
  @ApiOperation({ summary: 'Database health check' })
  async checkDatabase() {
    return this.healthService.checkDatabase();
  }
}

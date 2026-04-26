import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { DeploymentsService } from './deployments.service';
import { CreateDeploymentDto, UpdateDeploymentStatusDto } from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, Public } from '../auth/decorators';

@ApiTags('deployments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('deployments')
export class DeploymentsController {
  constructor(private deploymentsService: DeploymentsService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new deployment' })
  create(@CurrentUser() user: any, @Body() dto: CreateDeploymentDto) {
    return this.deploymentsService.create(user.id, dto);
  }

  @Get('recent')
  @ApiOperation({ summary: 'Get recent deployments' })
  getRecent(@CurrentUser() user: any, @Query('limit') limit?: number) {
    return this.deploymentsService.getRecentDeployments(user.id, limit || 10);
  }

  @Get('project/:projectId')
  @ApiOperation({ summary: 'Get deployments for a project' })
  findByProject(
    @Param('projectId') projectId: string,
    @CurrentUser() user: any,
  ) {
    return this.deploymentsService.findByProject(projectId, user.id);
  }

  @Public()
  @Get(':id/chain')
  @ApiOperation({ summary: 'Get full retry chain for a deployment' })
  getRetryChain(@Param('id') id: string) {
    return this.deploymentsService.getRetryChain(id);
  }

  @Public()
  @Get(':id')
  @ApiOperation({ summary: 'Get a deployment by ID (public)' })
  findOne(@Param('id') id: string) {
    return this.deploymentsService.findOnePublic(id);
  }

  @Put(':id/status')
  @ApiOperation({ summary: 'Update deployment status (internal)' })
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateDeploymentStatusDto,
  ) {
    return this.deploymentsService.updateStatus(id, dto);
  }

  @Post(':id/cancel')
  @ApiOperation({ summary: 'Cancel a deployment' })
  cancel(@Param('id') id: string, @CurrentUser() user: any) {
    return this.deploymentsService.cancel(id, user.id);
  }

  @Post(':id/rollback')
  @ApiOperation({ summary: 'Rollback to a previous deployment' })
  rollback(
    @Param('id') id: string,
    @Query('projectId') projectId: string,
    @CurrentUser() user: any,
  ) {
    return this.deploymentsService.rollback(projectId, id, user.id);
  }
}

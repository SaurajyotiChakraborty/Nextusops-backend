import { IsString, IsOptional, IsEnum } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateDeploymentDto {
  @ApiProperty()
  @IsString()
  projectId: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  commitSha?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  commitMessage?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  branch?: string;
}

export enum DeploymentStatus {
  PENDING = 'PENDING',
  QUEUED = 'QUEUED',
  BUILDING = 'BUILDING',
  DEPLOYING = 'DEPLOYING',
  SUCCESS = 'SUCCESS',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

export class UpdateDeploymentStatusDto {
  @ApiProperty({ enum: DeploymentStatus })
  @IsEnum(DeploymentStatus)
  status: DeploymentStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  buildLogs?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  url?: string;
}

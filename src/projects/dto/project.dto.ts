import { IsString, IsOptional, IsEnum } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export enum Framework {
  AUTO = 'AUTO',
  NEXTJS = 'NEXTJS',
  REACT = 'REACT',
  VUE = 'VUE',
  ANGULAR = 'ANGULAR',
  SVELTE = 'SVELTE',
  NUXT = 'NUXT',
  ASTRO = 'ASTRO',
  GATSBY = 'GATSBY',
  REMIX = 'REMIX',
  EXPRESS = 'EXPRESS',
  NESTJS = 'NESTJS',
  FASTIFY = 'FASTIFY',
  DJANGO = 'DJANGO',
  FLASK = 'FLASK',
  LARAVEL = 'LARAVEL',
  PHP = 'PHP',
  RAILS = 'RAILS',
  SPRINGBOOT = 'SPRINGBOOT',
  STATIC = 'STATIC',
  OTHER = 'OTHER',
}

export class CreateProjectDto {
  @ApiProperty()
  @IsString()
  name: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  repositoryUrl?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  repositoryType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  branch?: string;

  @ApiPropertyOptional({ enum: Framework })
  @IsOptional()
  @IsEnum(Framework)
  framework?: Framework;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  buildCommand?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  startCommand?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  installCommand?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  teamId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  environmentVariables?: Record<string, string>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  cpuLimit?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  memoryLimit?: string;

  @ApiPropertyOptional()
  @IsOptional()
  replicas?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  yamlConfig?: string;
}

export class UpdateProjectDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  branch?: string;

  @ApiPropertyOptional({ enum: Framework })
  @IsOptional()
  @IsEnum(Framework)
  framework?: Framework;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  buildCommand?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  startCommand?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  installCommand?: string;

  @ApiPropertyOptional()
  @IsOptional()
  environmentVariables?: Record<string, string>;
}

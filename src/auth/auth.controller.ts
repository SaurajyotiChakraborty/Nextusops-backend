import {
  Controller,
  Post,
  Patch,
  Delete,
  Body,
  Get,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { CurrentUser, Public } from './decorators';

class SyncUserDto {
  clerkId: string;
  email: string;
  name?: string;
}

class UpdateProfileDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsOptional()
  notifyDeployments?: boolean;

  @IsOptional()
  notifyAIOps?: boolean;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Public()
  @Post('sync')
  @ApiOperation({ summary: 'Sync user from Clerk to database' })
  async syncUser(@Body() dto: SyncUserDto) {
    const user = await this.authService.validateOrCreateUser(
      dto.clerkId,
      dto.email,
      dto.name,
    );
    return this.authService.generateToken(user.id, user.clerkId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current authenticated user' })
  async getMe(@CurrentUser() user: any) {
    return this.authService.getUserByClerkId(user.clerkId);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update current user profile' })
  async updateMe(@CurrentUser() user: any, @Body() dto: UpdateProfileDto) {
    return this.authService.updateUserProfile(user.clerkId, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete current user account' })
  async deleteMe(@CurrentUser() user: any) {
    await this.authService.deleteUser(user.clerkId);
    return { success: true };
  }
}

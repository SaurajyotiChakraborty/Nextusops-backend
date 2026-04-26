import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AIOpsController } from './ai-ops.controller';
import { AIOpsService } from './ai-ops.service';
import { ErrorAnalyzerService, GeminiProvider } from './error-analyzer.service';
import { SecurityScannerService } from './security-scanner.service';
import { AIChatService } from './ai-chat.service';
import { PrismaModule } from '../prisma/prisma.module';
import { GitModule } from '../common/git/git.module';

@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    GitModule,
  ],
  controllers: [AIOpsController],
  providers: [
    AIOpsService,
    ErrorAnalyzerService,
    GeminiProvider,
    SecurityScannerService,
    AIChatService,
  ],
  exports: [
    AIOpsService,
    ErrorAnalyzerService,
    SecurityScannerService,
    AIChatService,
  ],
})
export class AIOpsModule {}

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { ClinicReviewController } from './clinic-review.controller.js';
import { ClinicReviewPublicController } from './clinic-review-public.controller.js';
import { ClinicReviewService } from './clinic-review.service.js';

@Module({
  imports: [ConfigModule, PrismaModule, NotificationsModule],
  controllers: [ClinicReviewController, ClinicReviewPublicController],
  providers: [ClinicReviewService],
  exports: [ClinicReviewService],
})
export class ClinicReviewModule {}

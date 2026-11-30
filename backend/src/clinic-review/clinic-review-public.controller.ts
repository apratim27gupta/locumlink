import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { Public } from '../auth/decorators/public.decorator.js';
import { ClinicReviewService } from './clinic-review.service.js';
import { SubmitClinicReviewDto } from './clinic-review.dto.js';

/** Tokenized email-link access - no locum sign-in required. */
@Public()
@Controller('public/clinic-review')
export class ClinicReviewPublicController {
  constructor(private readonly service: ClinicReviewService) {}

  @Get(':applicationId')
  get(
    @Param('applicationId') applicationId: string,
    @Query('token') token: string,
  ) {
    return this.service.getByAccessToken(applicationId, token);
  }

  @Post(':applicationId')
  @HttpCode(HttpStatus.OK)
  submit(
    @Param('applicationId') applicationId: string,
    @Query('token') token: string,
    @Body() dto: SubmitClinicReviewDto,
  ) {
    return this.service.submitByAccessToken(applicationId, token, dto);
  }
}

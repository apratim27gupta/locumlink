import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Role } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { ClinicReviewService } from './clinic-review.service.js';
import { SubmitClinicReviewDto } from './clinic-review.dto.js';

interface JwtRequest {
  user: {
    id: string;
    email: string;
    role: string;
  };
}

@Controller('locum/clinic-review')
@UseGuards(AuthGuard('jwt'))
@Roles(Role.LOCUM)
export class ClinicReviewController {
  constructor(private readonly service: ClinicReviewService) {}

  @Get(':applicationId')
  get(@Req() req: JwtRequest, @Param('applicationId') applicationId: string) {
    return this.service.getForLocum(req.user.id, applicationId);
  }

  @Post(':applicationId')
  @HttpCode(HttpStatus.OK)
  submit(
    @Req() req: JwtRequest,
    @Param('applicationId') applicationId: string,
    @Body() dto: SubmitClinicReviewDto,
  ) {
    return this.service.submitForLocum(req.user.id, applicationId, dto);
  }
}

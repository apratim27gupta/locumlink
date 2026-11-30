import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  CLINIC_REVIEW_RATINGS,
  CLINIC_REVIEW_WORK_AGAIN,
} from './clinic-review.constants.js';

export class SubmitClinicReviewDto {
  @IsIn(CLINIC_REVIEW_RATINGS)
  organization!: (typeof CLINIC_REVIEW_RATINGS)[number];

  @IsIn(CLINIC_REVIEW_RATINGS)
  facilities!: (typeof CLINIC_REVIEW_RATINGS)[number];

  @IsIn(CLINIC_REVIEW_RATINGS)
  staffSupport!: (typeof CLINIC_REVIEW_RATINGS)[number];

  @IsIn(CLINIC_REVIEW_RATINGS)
  postingAccuracy!: (typeof CLINIC_REVIEW_RATINGS)[number];

  @IsIn(CLINIC_REVIEW_WORK_AGAIN)
  workAgain!: (typeof CLINIC_REVIEW_WORK_AGAIN)[number];

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  comments?: string;
}

import { IsIn, IsString, MaxLength } from 'class-validator';

/**
 * The banner above the calendar: the review button, "Don't ask me again",
 * or the close button, which ends the banner only.
 */
export class ReviewAskDto {
  @IsIn(['review', 'stop', 'close'])
  action: 'review' | 'stop' | 'close';
}

/** What the page a review ask email link opens sends back. */
export class ReviewAskLinkDto {
  @IsString()
  @MaxLength(100)
  user: string;

  @IsString()
  @MaxLength(100)
  sig: string;
}

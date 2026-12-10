import { IsBoolean, IsOptional } from 'class-validator';

export class EmailNotificationsDto {
  @IsBoolean()
  sendSuccessEmails: boolean;

  @IsBoolean()
  sendFailureEmails: boolean;

  @IsBoolean()
  sendStreakEmails: boolean;

  // Channel status emails. Optional, so a client that does not send it
  // leaves the setting as it is.
  @IsOptional()
  @IsBoolean()
  sendInfoEmails?: boolean;
}


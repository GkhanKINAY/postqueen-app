import { IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * What the dashboard sends a third-party method (POST
 * /third-party/function/:id/:name). Each method reads its own fields; the
 * ones declared here are capped for all of them.
 */
export class ThirdPartyFunctionDto {
  // Text a method hands to a model PostQueen pays for (a voice script is
  // written from the post's text). Uncapped, one request could send any
  // length.
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  text?: string;
}

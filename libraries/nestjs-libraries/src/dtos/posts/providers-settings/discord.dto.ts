import { IsDefined, IsString, Matches, MinLength } from 'class-validator';
import { JSONSchema } from 'class-validator-jsonschema';

export class DiscordDto {
  @MinLength(1)
  @IsDefined()
  @IsString()
  // A Discord id (snowflake) is a number of up to 20 digits.
  @Matches(/^\d{1,20}$/, {
    message:
      'Channel must be the numeric channel id (use the channels list of the channel to find it), not the channel name',
  })
    @JSONSchema({
    description: 'Channel must be an id',
  })
  channel: string;
}

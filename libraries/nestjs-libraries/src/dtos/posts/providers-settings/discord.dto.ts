import { IsDefined, IsString, Matches, MinLength } from 'class-validator';
import { JSONSchema } from 'class-validator-jsonschema';

export class DiscordDto {
  // A Discord id (snowflake) is a number of up to 20 digits. class-validator
  // reports the decorators from the bottom up and the composer shows the first
  // message, so this one stays on top: an empty channel still says so first.
  @Matches(/^\d{1,20}$/, {
    message:
      'Choose a channel from the list. Through the API, use the numeric channel id from the channels list, not the channel name.',
  })
  @MinLength(1)
  @IsDefined()
  @IsString()
    @JSONSchema({
    description: 'Channel must be an id',
  })
  channel: string;
}

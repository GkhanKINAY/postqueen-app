import {
  IsDefined,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

// What a plug's field may hold, in characters. The form is a plain textarea,
// and the longest post a network with an auto plug takes is X Premium's
// 25,000, so no plug text a network would take is refused.
export const MAX_PLUG_FIELD_LENGTH = 30_000;

export class FieldsDto {
  @IsString()
  @IsDefined()
  name: string;

  @IsString()
  @IsDefined()
  @MaxLength(MAX_PLUG_FIELD_LENGTH)
  value: string;
}

export class PlugDto {
  @IsString()
  @IsDefined()
  func: string;

  @Type(() => FieldsDto)
  @ValidateNested({ each: true })
  @IsDefined()
  fields: FieldsDto[];
}

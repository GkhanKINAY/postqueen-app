import {
  IsOptional,
  IsString,
  IsNumber,
  Min,
  Max,
  MinLength,
  MaxLength,
  IsArray,
  IsDateString,
} from 'class-validator';
import { Transform } from 'class-transformer';

export class SearchPostsDto {
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  keywords: string;

  // Rows already read; Prisma's skip takes a 32-bit integer.
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(2147483647)
  @Transform(({ value }) => parseInt(value, 10))
  cursor?: number = 0;

  @IsOptional()
  @IsString()
  customer?: string;

  // Comma-separated channel ids, as the list view sends them. A repeated
  // `integrations=` arrives as an array, and `.split` on that threw a 500.
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @Transform(({ value }) =>
    (Array.isArray(value) ? value : [value])
      .flatMap((part) => (part ? String(part).split(',') : []))
      .filter(Boolean)
  )
  integrations?: string[];

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;
}

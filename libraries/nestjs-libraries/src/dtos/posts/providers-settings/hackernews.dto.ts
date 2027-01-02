import {
  IsDefined,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { JSONSchema } from 'class-validator-jsonschema';

export class HackerNewsDto {
  @MinLength(1)
  @MaxLength(80)
  @IsDefined()
  @IsString()
  @JSONSchema({
    description: 'Title of the submission, 80 characters at most',
  })
  title: string;

  @ValidateIf((o) => o.url)
  @IsOptional()
  @IsUrl()
  @JSONSchema({
    description:
      'Link of the submission. Without it the text of the post is submitted alone',
  })
  url?: string;
}

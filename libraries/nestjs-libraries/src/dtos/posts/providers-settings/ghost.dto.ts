import {
  IsArray,
  IsDefined,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { JSONSchema } from 'class-validator-jsonschema';

export class GhostTagsSettings {
  @IsString()
  value: string;

  @IsString()
  label: string;
}

export class GhostDto {
  @MinLength(1)
  @MaxLength(255)
  @IsDefined()
  @IsString()
  @JSONSchema({
    description: 'Title of the post, 255 characters at most',
  })
  title: string;

  @IsArray()
  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => GhostTagsSettings)
  @JSONSchema({
    description:
      'Tags of the post, value and label are both the name of the tag. A tag the site does not have yet is created',
  })
  tags?: GhostTagsSettings[];

  @ValidateIf((o) => o.canonical_url)
  @IsOptional()
  @IsUrl()
  @JSONSchema({
    description:
      'Address of the original article when the post was first published somewhere else',
  })
  canonical_url?: string;
}

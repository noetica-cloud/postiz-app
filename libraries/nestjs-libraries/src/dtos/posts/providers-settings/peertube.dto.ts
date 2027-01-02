import {
  ArrayMaxSize,
  IsArray,
  IsDefined,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { JSONSchema } from 'class-validator-jsonschema';

export class PeertubeTagsSettings {
  @IsString()
  value: string;

  // PeerTube accepts tags of 2 to 30 characters
  @IsString()
  @MinLength(2)
  @MaxLength(30)
  label: string;
}

export class PeertubeDto {
  // PeerTube's own limits: a video name has 3 to 120 characters
  @IsString()
  @MinLength(3)
  @MaxLength(120)
  @IsDefined()
  @JSONSchema({
    description: 'Name of the video, 3 to 120 characters',
  })
  title: string;

  @IsString()
  @MinLength(1)
  @IsDefined()
  @JSONSchema({
    description: 'Channel must be an id, one of the channels of the account',
  })
  channel: string;

  @IsArray()
  @IsOptional()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => PeertubeTagsSettings)
  tags?: PeertubeTagsSettings[];
}

import { IsDefined, IsString, MaxLength, MinLength } from 'class-validator';
import { JSONSchema } from 'class-validator-jsonschema';

export class DiscourseDto {
  @MinLength(1)
  @MaxLength(255)
  @IsDefined()
  @IsString()
  @JSONSchema({
    description:
      'Title of the topic. The forum sets its own minimum length, 15 characters by default',
  })
  title: string;

  @MinLength(1)
  @IsDefined()
  @IsString()
  @JSONSchema({
    description: 'Category must be an id',
  })
  category: string;
}

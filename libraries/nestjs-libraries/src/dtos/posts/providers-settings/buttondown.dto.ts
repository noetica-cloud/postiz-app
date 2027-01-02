import { IsDefined, IsString, MaxLength, MinLength } from 'class-validator';
import { JSONSchema } from 'class-validator-jsonschema';

export class ButtondownDto {
  @MinLength(1)
  @MaxLength(2000)
  @IsDefined()
  @IsString()
  @JSONSchema({
    description: 'Subject line of the email',
  })
  subject: string;
}

import { IsIn, IsOptional, IsString } from 'class-validator';
import { JSONSchema } from 'class-validator-jsonschema';

export class MisskeyDto {
  @IsOptional()
  @IsString()
  @IsIn(['public', 'home', 'followers'])
  @JSONSchema({
    description:
      'Who can see the note: public (everyone, shown on the public timelines), home (everyone, home timelines only) or followers. Defaults to public',
  })
  visibility?: 'public' | 'home' | 'followers';
}

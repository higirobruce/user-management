import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class PaginationQueryDto {
  @ApiPropertyOptional({ default: 50, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  count?: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  offset?: number;
}

export class ListMessagesQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description:
      'ISO timestamp. When set, returns only what changed after it ' +
      '({ updated, deleted }) — use this for polling.',
  })
  @IsOptional()
  @IsISO8601()
  since?: string;
}

export class SearchMessagesQueryDto extends PaginationQueryDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  q: string;
}

export class PostMessageDto {
  @ApiProperty({ example: 'Hello @jane.doe - please review' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  text: string;

  @ApiPropertyOptional({
    description: 'Id of the parent message when replying in a thread',
    nullable: true,
  })
  @IsOptional()
  @IsString()
  tmid?: string | null;
}

export class UpdateMessageDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  text: string;
}

export class UploadFileDto {
  @ApiPropertyOptional({ description: 'Message text to post with the file' })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  text?: string;

  @ApiPropertyOptional({ description: 'Parent message id, for a thread reply' })
  @IsOptional()
  @IsString()
  tmid?: string;
}

export class UrlPreviewQueryDto {
  @ApiProperty()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2000)
  url: string;
}

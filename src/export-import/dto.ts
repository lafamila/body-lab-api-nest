import { IsInt, IsObject, IsOptional, IsString, Min } from 'class-validator';

export class ImportBodyLabDataDto {
  @IsOptional()
  @IsString()
  exportedAt?: string;

  @IsInt()
  @Min(1)
  schemaVersion!: number;

  @IsObject()
  data!: Record<string, unknown>;
}

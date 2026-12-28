import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';

/** POST /users/me/withdrawal-code/ask-support. */
export class AskSupportDto {
  /** How staff can reach the customer, such as a new phone number. */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsOptional()
  @IsString()
  @MaxLength(100)
  contact?: string;
}

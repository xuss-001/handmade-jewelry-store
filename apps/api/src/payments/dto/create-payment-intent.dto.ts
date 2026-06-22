import { IsNotEmpty, IsOptional, IsString, IsUUID } from 'class-validator'

export class CreatePaymentIntentDto {
  @IsString()
  @IsNotEmpty()
  orderId: string

  @IsUUID()
  @IsOptional()
  guestToken?: string
}

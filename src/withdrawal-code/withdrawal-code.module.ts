import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { WithdrawalCodeAdminController } from './withdrawal-code-admin.controller';
import { WithdrawalCodeAdminService } from './withdrawal-code-admin.service';
import { WithdrawalCodeRequestsController } from './withdrawal-code-requests.controller';
import { WithdrawalCodeController } from './withdrawal-code.controller';
import { WithdrawalCodeService } from './withdrawal-code.service';

/**
 * The withdrawal code: the /users/me/withdrawal-code routes, the customers
 * who forgot theirs and staff's answer to them, and the service
 * WithdrawalsService asks before every withdrawal.
 * PrismaService and ConfigService are global.
 */
@Module({
  imports: [RealtimeModule],
  // "me" first: the staff controller's ":id" would match it too.
  controllers: [
    WithdrawalCodeController,
    WithdrawalCodeAdminController,
    WithdrawalCodeRequestsController,
  ],
  providers: [WithdrawalCodeService, WithdrawalCodeAdminService],
  exports: [WithdrawalCodeService],
})
export class WithdrawalCodeModule {}

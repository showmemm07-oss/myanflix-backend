import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { RequirePermissions } from '../roles/decorators/permissions.decorator';
import { PermissionsGuard } from '../roles/guards/permissions.guard';
import { WithdrawalCodeAdminService } from './withdrawal-code-admin.service';

/**
 * What the customer's page in the admin shows about their withdrawal code.
 * Super Admin only until a role is given USERS.WITHDRAWAL_CODE_RESET. Staff
 * never see or choose a code, and remove one only by accepting the customer's
 * request (WithdrawalCodeRequestsController).
 */
@Controller('users/:id/withdrawal-code')
@UseGuards(PermissionsGuard)
@RequirePermissions('USERS.WITHDRAWAL_CODE_RESET')
export class WithdrawalCodeAdminController {
  constructor(private readonly withdrawalCodes: WithdrawalCodeAdminService) {}

  @Get()
  status(@Param('id', ParseUUIDPipe) id: string) {
    return this.withdrawalCodes.getStatus(id);
  }
}

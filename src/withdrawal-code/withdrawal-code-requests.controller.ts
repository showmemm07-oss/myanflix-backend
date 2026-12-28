import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { RequirePermissions } from '../roles/decorators/permissions.decorator';
import { PermissionsGuard } from '../roles/guards/permissions.guard';
import { AcceptCodeRequestDto } from './dto/accept-code-request.dto';
import { WithdrawalCodeAdminService } from './withdrawal-code-admin.service';

/**
 * The admin "Code requests" page: customers who forgot their withdrawal code
 * and ask for a new one. Staff's answer here is the only way to one, so there
 * is no route that removes a code without a request.
 */
@Controller('withdrawal-code-requests')
@UseGuards(PermissionsGuard)
@RequirePermissions('USERS.WITHDRAWAL_CODE_RESET')
export class WithdrawalCodeRequestsController {
  constructor(private readonly withdrawalCodes: WithdrawalCodeAdminService) {}

  @Get()
  list(@Query() query: PaginationQueryDto) {
    return this.withdrawalCodes.listRequests(query);
  }

  @Post(':id/accept')
  @HttpCode(HttpStatus.NO_CONTENT)
  accept(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AcceptCodeRequestDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.withdrawalCodes.acceptRequest(id, dto.reason, actor);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.NO_CONTENT)
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.withdrawalCodes.rejectRequest(id, actor);
  }
}

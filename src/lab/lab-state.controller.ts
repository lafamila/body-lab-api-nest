import { Body, Controller, Get, Header, Put, UseGuards } from '@nestjs/common';
import { AuthAccountParam } from '../auth/auth-account.decorator';
import { AuthAccount } from '../auth/auth.types';
import { BodyLabSessionGuard } from '../auth/body-lab-session.guard';
import { LabStateService } from './lab-state.service';

@UseGuards(BodyLabSessionGuard)
@Controller('lab/state')
export class LabStateController {
  constructor(private readonly state: LabStateService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  read(@AuthAccountParam() account: AuthAccount) { return this.state.read(account.accountId); }

  @Put()
  @Header('Cache-Control', 'no-store')
  write(@AuthAccountParam() account: AuthAccount, @Body() input: unknown) {
    return this.state.write(account.accountId, input, account.permission);
  }
}

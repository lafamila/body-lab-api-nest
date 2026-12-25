import { Body, Controller, Get, Header, Headers, Put, UseGuards } from '@nestjs/common';
import { AuthAccountParam } from '../auth/auth-account.decorator';
import { AuthAccount } from '../auth/auth.types';
import { BodyLabSessionGuard } from '../auth/body-lab-session.guard';
import { LabStateService } from './lab-state.service';
import { MORNING_FORECAST, PERSONAL_TREND } from './lab-document';

@UseGuards(BodyLabSessionGuard)
@Controller('lab/state')
export class LabStateController {
  constructor(private readonly state: LabStateService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  read(@AuthAccountParam() account: AuthAccount) { return this.state.read(account.accountId); }

  @Put()
  @Header('Cache-Control', 'no-store')
  write(@AuthAccountParam() account: AuthAccount, @Body() input: unknown,
    @Headers('x-body-lab-features') features?: string) {
    const tokens = new Set(features?.split(',').map(token => token.trim()));
    return this.state.write(account.accountId, input, account.permission, tokens.has(PERSONAL_TREND), tokens.has(MORNING_FORECAST));
  }
}

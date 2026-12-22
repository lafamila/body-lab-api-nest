import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DatabaseModule } from '../database/database.module';
import { SyncModule } from '../sync/sync.module';
import { LabStateController } from './lab-state.controller';
import { LabStateService } from './lab-state.service';

@Module({
  imports: [AuthModule, DatabaseModule, SyncModule],
  controllers: [LabStateController],
  providers: [LabStateService],
  exports: [LabStateService],
})
export class LabStateModule {}

import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { LabStateModule } from '../lab/lab-state.module';
import { AuthModule } from '../auth/auth.module';
import { LogsModule } from '../logs/logs.module';
import { PredictionsModule } from '../predictions/predictions.module';
import { SyncModule } from '../sync/sync.module';
import { ExportImportController } from './export-import.controller';
import { ExportImportService } from './export-import.service';

@Module({
  imports: [AuthModule, LogsModule, PredictionsModule, SyncModule, DatabaseModule, LabStateModule],
  controllers: [ExportImportController],
  providers: [ExportImportService],
  exports: [ExportImportService],
})
export class ExportImportModule {}

import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DatabaseModule } from '../database/database.module';
import { SyncModule } from '../sync/sync.module';
import { LabStateController } from './lab-state.controller';
import { LabStateService } from './lab-state.service';
import { MealPhotoController } from './meal-photo.controller';
import { MealPhotoService } from './meal-photo.service';
import { LabPhotoStorage } from './photo-storage';

@Module({
  imports: [AuthModule, DatabaseModule, SyncModule],
  controllers: [LabStateController, MealPhotoController],
  providers: [LabStateService, MealPhotoService, LabPhotoStorage],
  exports: [LabStateService],
})
export class LabStateModule {}

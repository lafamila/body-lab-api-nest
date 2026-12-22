import { BadRequestException, Injectable } from '@nestjs/common';
import { SyncService } from '../sync/sync.service';
import { PredictionConfigItemDto, PredictionConfigKind, PredictionConfigStatusDto, UpsertPredictionConfigItemDto } from './dto';
import { hydratePredictionConfigItem, isRetiredMealPreset, normalizePredictionConfigPayload } from './prediction-config-metadata';
import { PredictionConfigRepository } from './prediction-config.repository';

const REQUIRED_GLOBALS: { key: string; label: string }[] = [
  { key: 'fasting_threshold_hours', label: 'Fasting threshold hours' },
  { key: 'fasting_hour_kg', label: 'Fasting kg per hour' },
  { key: 'steps_10000_kg', label: 'Steps kg per 10000' },
  { key: 'daily_base_delta_kg', label: 'Daily base delta kg' },
  { key: 'next_day_fasted_weight_hour', label: 'Next-day fasted weight hour' },
];
const REQUIRED_KINDS: Exclude<PredictionConfigKind, 'global'>[] = ['meal', 'drink', 'bathroom', 'workout'];

@Injectable()
export class PredictionConfigService {
  constructor(
    private readonly repository: PredictionConfigRepository,
    private readonly sync: SyncService,
  ) {}

  async list(accountId: string, includeInactive = false): Promise<PredictionConfigItemDto[]> {
    const items = await this.repository.list(accountId, includeInactive);
    return items.map((item) => hydratePredictionConfigItem(item));
  }

  async status(accountId: string): Promise<PredictionConfigStatusDto> {
    const items = await this.list(accountId, false);
    const activeByGlobalKey = new Map(
      items.filter((item) => item.kind === 'global' && item.isActive).map((item) => [item.key, item]),
    );
    const requiredGlobals = REQUIRED_GLOBALS.map((requirement) => {
      const item = activeByGlobalKey.get(requirement.key) ?? null;
      return {
        ...requirement,
        present: Boolean(item),
        item,
      };
    });
    const requiredKinds = REQUIRED_KINDS.map((kind) => {
      const activeCount = items.filter((item) => item.kind === kind && item.isActive).length;
      return {
        kind,
        minActive: 1,
        activeCount,
        present: activeCount >= 1,
      };
    });
    const missingGlobalKeys = requiredGlobals.filter((requirement) => !requirement.present).map((requirement) => requirement.key);
    const missingKinds = requiredKinds.filter((requirement) => !requirement.present).map((requirement) => requirement.kind);
    const isReady = missingGlobalKeys.length === 0 && missingKinds.length === 0;
    return {
      isReady,
      requiresSetup: !isReady,
      missingGlobalKeys,
      missingKinds,
      requiredGlobals,
      requiredKinds,
      checkedAt: new Date().toISOString(),
    };
  }

  async upsert(accountId: string, payload: UpsertPredictionConfigItemDto): Promise<PredictionConfigItemDto> {
    if (isRetiredMealPreset(payload)) throw new BadRequestException('This legacy meal preset is retired');
    if (payload.kind === 'global') {
      throw new BadRequestException('Global prediction config keys cannot be created');
    }
    const item = hydratePredictionConfigItem(
      await this.repository.upsert(accountId, normalizePredictionConfigPayload(payload)),
    );
    await this.publishConfig(accountId);
    return item;
  }

  async update(accountId: string, id: string, payload: UpsertPredictionConfigItemDto): Promise<PredictionConfigItemDto> {
    if (isRetiredMealPreset(payload)) throw new BadRequestException('This legacy meal preset is retired');
    const item = hydratePredictionConfigItem(
      await this.repository.update(accountId, id, normalizePredictionConfigPayload(payload)),
    );
    await this.publishConfig(accountId);
    return item;
  }

  async delete(accountId: string, id: string): Promise<PredictionConfigItemDto> {
    const item = await this.repository.softDelete(accountId, id);
    await this.publishConfig(accountId);
    return item;
  }

  async replaceAll(accountId: string, payloads: UpsertPredictionConfigItemDto[]): Promise<PredictionConfigItemDto[]> {
    const active = payloads.filter(payload => !isRetiredMealPreset(payload)).map(normalizePredictionConfigPayload);
    const items = (await this.repository.replaceAll(accountId, active)).map(
      (item) => hydratePredictionConfigItem(item),
    );
    await this.publishConfig(accountId);
    return items;
  }

  private async publishConfig(accountId: string): Promise<void> {
    await this.sync.publishPredictionConfig(accountId, await this.list(accountId, false));
  }
}

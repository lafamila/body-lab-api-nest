import { BadRequestException } from '@nestjs/common';
import { validateDocument } from '../src/lab/lab-document';
import { LabStateService } from '../src/lab/lab-state.service';
import { LogsRepository } from '../src/logs/logs.repository';

const document = {schemaVersion:1, days:{}, goals:[], exercises:[], bests:{}, favorites:[], calibrations:[], basalFactor:1};
const meal = {id:'13677025-75d1-43e2-9798-4eb07d9762bf', date:'2026-01-01T00:00:00Z', name:' Lunch ',
  unit:'g', base:100, amount:100, nutrients:{protein:22}, ingredients:[], sprite:1, source:'manual'};

describe('retired meal request boundary', () => {
  it('rejects imported templates, not native meals or custom names with the same words', () => {
    expect(() => validateDocument({...document, favorites:[{...meal, source:'legacy'}]})).toThrow(BadRequestException);
    const custom = {...document, favorites:[meal, {...meal, source:'legacy', name:'Late lunch'}]};
    expect(validateDocument(custom)).toBe(custom);
  });
  it('maps a tombstoned category UUID in a Lab document to 400 without notification', async () => {
    const query = jest.fn().mockResolvedValueOnce({rows:[]}).mockRejectedValueOnce({
      code:'23514', constraint:'no_legacy_meal_templates'});
    const publish = jest.fn();
    const state = new LabStateService({query} as never, {publish} as never);
    await expect(state.write('a',{revision:0,document})).rejects.toThrow(BadRequestException);
    expect(publish).not.toHaveBeenCalled();
  });
  it.each([['23514','no_bare_retired_meal_key'],['23503','meal_logs_meal_category_id_fkey']])(
    'maps stale meal log writes (%s) to 400 including partial updates', async (code, constraint) => {
      const query = jest.fn().mockRejectedValue({code, constraint});
      const logs = new LogsRepository({query} as never);
      await expect(logs.create('meals','a',{label:'salad'})).rejects.toThrow(BadRequestException);
      await expect(logs.update('meals','a','id',{label:'salad'})).rejects.toThrow(BadRequestException);
    });
});

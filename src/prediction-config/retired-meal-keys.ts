// Exact V1 keys, plus the original taxonomy codes and their display labels.
export const retiredConfigMealKeys = new Set(['balance', 'balanced', 'protein', 'meat', 'salad', 'carb', 'vegetable', 'fried', 'sugar', 'salt']);
const legacyMealNames = new Set([...retiredConfigMealKeys, 'breakfast', 'lunch', 'dinner', 'snack',
  'high_sodium', 'high_carb', 'high sodium', 'high carb']);

export function isLegacyMealName(value: unknown): boolean {
  return typeof value === 'string' && legacyMealNames.has(value.trim().toLowerCase());
}

-- The V1 shortcut catalog plus the original meal seeds in migrations 003/006.
create function lab_meal_token(value text) returns text
language sql immutable parallel safe as $$
  select lower(regexp_replace(value, '^[[:space:]]+|[[:space:]]+$', '', 'g'))
$$;

create function lab_retired_meal_key(value text) returns boolean
language sql immutable parallel safe as $$
  select coalesce(lab_meal_token(value) in
    ('balance','balanced','protein','meat','salad','carb','vegetable','fried','sugar','salt'), false)
$$;

create function lab_retired_meal_name(value text) returns boolean
language sql immutable parallel safe as $$
  select lab_retired_meal_key(value) or coalesce(lab_meal_token(value) in
    ('breakfast','lunch','dinner','snack','high_sodium','high_carb','high sodium','high carb'), false)
$$;

delete from prediction_config_items
where kind = 'meal' and lab_retired_meal_key(key)
  and (account_id is null or lab_meal_token(label) = key);

alter table prediction_config_items add constraint no_retired_meal_preset
  check (not (kind = 'meal' and lab_retired_meal_key(key)
    and (account_id is null or lab_meal_token(label) = key)));

-- Retain edited custom items, removing only retired presentation metadata.
update prediction_config_items set metadata = metadata - 'shortcutKey', updated_at = now()
where kind = 'meal' and lab_retired_meal_key(metadata->>'shortcutKey');
update prediction_config_items set metadata = metadata - 'iconKey', updated_at = now()
where kind = 'meal' and left(metadata->>'iconKey', 5) = 'meal_'
  and lab_retired_meal_key(substr(metadata->>'iconKey', 6));

-- Neither legacy FK cascades. Keep the dated records and their display labels.
create temporary table retired_meal_categories on commit drop as
select id, code, label from taxonomy_categories where kind = 'meal' and (
  (lab_retired_meal_key(code) and lower(btrim(label)) = code)
  or (code,label) in (('breakfast','Breakfast'),('lunch','Lunch'),('dinner','Dinner'),
                      ('snack','Snack'),('high_sodium','High sodium'),('high_carb','High carb')));
-- APIMealLog sends either mealCategoryId or label, never metadata. Preserve
-- enriched records and custom names/notes instead of treating them as seeds.
delete from meal_logs m where nullif(btrim(m.notes), '') is null and m.metadata = '{}'
  and ((m.meal_category_id is null and lab_retired_meal_name(m.label))
    or exists (select 1 from retired_meal_categories c where c.id = m.meal_category_id
      and (m.label is null or lower(btrim(m.label)) in (c.code, lower(c.label)))));

update meal_logs m set meal_category_id = null, label = coalesce(m.label, c.label),
  metadata = case when m.metadata = '{}' and nullif(btrim(m.notes), '') is null and lab_retired_meal_name(m.label)
    then jsonb_build_object('previousCategoryId', c.id) else m.metadata end, updated_at = now()
from retired_meal_categories c where m.meal_category_id = c.id;
update manual_workout_logs w set exercise_category_id = null, updated_at = now()
from retired_meal_categories c where w.exercise_category_id = c.id;
delete from taxonomy_categories where id in (select id from retired_meal_categories);

-- Legacy clients also copied taxonomy UUIDs into meal.name. Freeze only the
-- deleted catalog UUIDs (not account or meal IDs) so stale backups stay blocked
-- and the CHECK remains immutable without depending on another table's rows.
do $migration$
declare retired_ids text[];
begin
  select coalesce(array_agg(id::text order by id), '{}'::text[]) into retired_ids from retired_meal_categories;
  execute format('create function lab_retired_import_name(value text) returns boolean
    language sql immutable parallel safe as %L',
    format('select lab_retired_meal_name(value) or coalesce(lab_meal_token(value) = any(%L::text[]), false)', retired_ids));
end $migration$;

alter table meal_logs add constraint no_bare_retired_meal_key
  check (not (meal_category_id is null and nullif(btrim(notes), '') is null
    and metadata = '{}' and lab_retired_meal_name(label)));

-- Match imported rows only. Manual meals, ingredients, nutrients, and history
-- are not catalog entries even if they contain exactly the same words.
create function lab_has_retired_meals(doc jsonb) returns boolean
language sql immutable parallel safe as $$
  select exists (
    select 1 from (
      select jsonb_path_query(doc, '$.days.*.meals[*] ? (@.source == "legacy").name') as name
      union all
      select jsonb_path_query(doc, '$.favorites[*] ? (@.source == "legacy").name')
    ) names where lab_retired_import_name(name #>> '{}')
  )
$$;

create function pg_temp.keep_lab_meals(meals jsonb) returns jsonb
language sql immutable strict as $$
  select coalesce(jsonb_agg(meal order by seq), '[]') from
    jsonb_array_elements(meals) with ordinality as entries(meal, seq)
  where not (meal->>'source' is not distinct from 'legacy' and lab_retired_import_name(meal->>'name'))
$$;

update lab_states s set document = s.document || jsonb_build_object(
  'favorites', pg_temp.keep_lab_meals(s.document->'favorites'),
  'days', coalesce((select jsonb_object_agg(day_key, case when kept = day->'meals' then day
    else jsonb_set(day, '{meals}', kept) || jsonb_build_object(
      'inputVersion', (day->>'inputVersion')::bigint + 1) end)
    from jsonb_each(s.document->'days') as days(day_key,day)
    cross join lateral (select pg_temp.keep_lab_meals(day->'meals') as kept) k), '{}')
), revision = revision + 1 where lab_has_retired_meals(s.document);

-- Reject stale/pre-020 backups and PUTs instead of silently acknowledging
-- a document different from the one the client believes was stored.
alter table lab_states add constraint no_legacy_meal_templates
  check (not lab_has_retired_meals(document));

-- Keys are private and unique per upload attempt, never derived from client IDs.
create table lab_meal_photos (
  account_id text not null references lab_states(account_id) on delete cascade,
  meal_id uuid not null,
  photo_id uuid not null,
  object_key text not null unique,
  digest text not null,
  status text not null check (status in ('uploading', 'ready', 'deleting', 'retired')),
  retry_at timestamptz,
  primary key (account_id, meal_id, photo_id)
);
create index lab_photo_work on lab_meal_photos(retry_at) where retry_at is not null;
create table lab_photo_garbage (
  object_key text primary key,
  retry_at timestamptz not null
);
create index lab_photo_garbage_due on lab_photo_garbage(retry_at);

create function lab_document_meals(doc jsonb) returns setof uuid
language sql immutable strict as $$
  select (meal->>'id')::uuid from jsonb_each(doc->'days') d,
    lateral jsonb_array_elements(d.value->'meals') meal
$$;

create function lab_queue_removed_photo() returns trigger language plpgsql as $$
begin
  if old.status <> 'retired' then
    insert into lab_photo_garbage values (old.object_key,
      case when old.status = 'uploading' then greatest(now(), old.retry_at) else now() end)
      on conflict do nothing;
  end if;
  return null;
end $$;
create trigger lab_queue_removed_photo after delete on lab_meal_photos
for each row execute function lab_queue_removed_photo();

create function lab_prune_removed_meals() returns trigger language plpgsql as $$
begin
  delete from lab_meal_photos where account_id = new.account_id
    and meal_id not in (select * from lab_document_meals(new.document));
  return null;
end $$;
create trigger lab_prune_removed_meals after update of document on lab_states
for each row execute function lab_prune_removed_meals();

create table lab_states (
  account_id text primary key,
  revision integer not null check (revision > 0),
  document jsonb not null check (jsonb_typeof(document) = 'object')
);

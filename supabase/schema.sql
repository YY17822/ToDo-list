-- =====================================================================
-- ToDo 後端資料表（Supabase / Postgres，schema: todo）
-- 使用方式：Supabase 後台 → SQL Editor → 貼上整份 → Run
-- 整份包在一個交易裡：任何一步出錯，全部不會生效。
-- =====================================================================
begin;

create schema if not exists todo;

-- ---------- 共用：自動更新 updated_at ----------
create or replace function todo.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ---------- 1. tasks：母任務 ----------
create table todo.tasks (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title       text not null check (length(btrim(title)) > 0),
  due_date    date,
  note        text not null default '',
  is_done     boolean not null default false,
  done_at     timestamptz,
  is_trashed  boolean not null default false,
  trashed_at  timestamptz,
  archived_at timestamptz,                   -- 封存時間；空白 = 未封存
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index tasks_user_id_idx on todo.tasks (user_id);

-- ---------- 2. subtasks：子任務 ----------
create table todo.subtasks (
  id          uuid primary key default gen_random_uuid(),
  task_id     uuid not null references todo.tasks(id) on delete cascade,
  title       text not null check (length(btrim(title)) > 0),
  due_date    date,
  note        text not null default '',
  is_done     boolean not null default false,
  done_at     timestamptz,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index subtasks_task_id_idx on todo.subtasks (task_id);

-- ---------- 3. tiers：緊急程度層級 ----------
create table todo.tiers (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name        text not null check (length(btrim(name)) > 0),
  max_days    integer,                       -- 空白 = 其餘全部（含無期限）
  color       text not null check (color ~ '^#[0-9A-Fa-f]{6}$'),
  hide_done   boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  -- 同一人天數上限不可重複；延到交易結束才檢查，才能一次對調兩個層級的天數
  constraint tiers_user_id_max_days_key unique (user_id, max_days) deferrable initially deferred
);
-- 每個使用者只能有一筆「其餘全部」
create unique index tiers_one_catchall_per_user on todo.tiers (user_id) where max_days is null;

-- ---------- 4. user_settings：個人設定 ----------
create table todo.user_settings (
  user_id     uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  group_by    text not null default 'earliest' check (group_by in ('earliest','self')),
  ui_theme    text not null default 'tech-light' check (ui_theme in ('classic','tech-light','tech-dark')),
  updated_at  timestamptz not null default now()
);

-- ---------- updated_at 觸發器 ----------
create trigger tasks_updated_at         before update on todo.tasks         for each row execute function todo.set_updated_at();
create trigger subtasks_updated_at      before update on todo.subtasks      for each row execute function todo.set_updated_at();
create trigger tiers_updated_at         before update on todo.tiers         for each row execute function todo.set_updated_at();
create trigger user_settings_updated_at before update on todo.user_settings for each row execute function todo.set_updated_at();

-- ---------- 列層級安全（RLS）：每個人只能讀寫自己的資料 ----------
alter table todo.tasks         enable row level security;
alter table todo.subtasks      enable row level security;
alter table todo.tiers         enable row level security;
alter table todo.user_settings enable row level security;

create policy "own tasks" on todo.tasks for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy "own subtasks" on todo.subtasks for all to authenticated
  using (exists (select 1 from todo.tasks t where t.id = task_id and t.user_id = (select auth.uid())))
  with check (exists (select 1 from todo.tasks t where t.id = task_id and t.user_id = (select auth.uid())));

create policy "own tiers" on todo.tiers for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy "own settings" on todo.user_settings for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- ---------- 權限：只開給已登入的使用者（未登入的 anon 完全看不到） ----------
grant usage on schema todo to authenticated, service_role;
grant select, insert, update, delete on all tables in schema todo to authenticated;
grant all on all tables in schema todo to service_role;

-- ---------- 5. labels：標籤（名稱＋顏色，由使用者自己建立） ----------
create table if not exists todo.labels (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name        text not null check (length(btrim(name)) > 0),
  color       text not null check (color ~ '^#[0-9A-Fa-f]{6}$'),
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  -- 同一人的標籤名稱不可重複；延到交易結束才檢查，才能一次對調兩個標籤的名稱
  constraint labels_user_id_name_key unique (user_id, name) deferrable initially deferred
);

-- ---------- 6. task_labels：哪個任務掛了哪個標籤（一筆一個配對） ----------
create table if not exists todo.task_labels (
  task_id     uuid not null references todo.tasks(id) on delete cascade,
  label_id    uuid not null references todo.labels(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (task_id, label_id)
);
create index if not exists task_labels_label_id_idx on todo.task_labels (label_id);

drop trigger if exists labels_updated_at on todo.labels;
create trigger labels_updated_at before update on todo.labels for each row execute function todo.set_updated_at();

alter table todo.labels      enable row level security;
alter table todo.task_labels enable row level security;

drop policy if exists "own labels" on todo.labels;
create policy "own labels" on todo.labels for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own task_labels" on todo.task_labels;
create policy "own task_labels" on todo.task_labels for all to authenticated
  using (exists (select 1 from todo.tasks t where t.id = task_id and t.user_id = (select auth.uid())))
  with check (exists (select 1 from todo.tasks t  where t.id = task_id  and t.user_id = (select auth.uid()))
          and exists (select 1 from todo.labels l where l.id = label_id and l.user_id = (select auth.uid())));

grant select, insert, update, delete on todo.labels, todo.task_labels to authenticated;
grant all on todo.labels, todo.task_labels to service_role;


-- ---------- 7. 重複事項（與 005_recurring.sql 相同） ----------
create table if not exists todo.task_series (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title       text not null check (length(btrim(title)) > 0),
  note        text not null default '',
  repeat_unit text not null check (repeat_unit in ('day','week','month')),
  weekday     smallint check (weekday between 0 and 6),      -- 每週：0=星期日 … 6=星期六
  month_day   smallint check (month_day between 1 and 31),   -- 每月：幾號（該月沒有這天時用月底）
  start_date  date not null,
  end_date    date not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint task_series_range check (end_date >= start_date and end_date <= start_date + 186),
  constraint task_series_weekday check ((repeat_unit = 'week') = (weekday is not null)),
  constraint task_series_month_day check ((repeat_unit = 'month') = (month_day is not null))
);
create index if not exists task_series_user_id_idx on todo.task_series (user_id);

create table if not exists todo.series_subtasks (
  id          uuid primary key default gen_random_uuid(),
  series_id   uuid not null references todo.task_series(id) on delete cascade,
  title       text not null check (length(btrim(title)) > 0),
  note        text not null default '',
  offset_days integer,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists series_subtasks_series_id_idx on todo.series_subtasks (series_id);

create table if not exists todo.series_labels (
  series_id   uuid not null references todo.task_series(id) on delete cascade,
  label_id    uuid not null references todo.labels(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (series_id, label_id)
);

-- 停止重複（刪除規則）時，已完成的那幾次保留下來，變回一般任務
alter table todo.tasks add column if not exists series_id uuid references todo.task_series(id) on delete set null;
create index if not exists tasks_series_id_idx on todo.tasks (series_id);
-- 同一個重複系列，同一天只會有一筆（避免兩台裝置同時產生）
create unique index if not exists tasks_series_due_key on todo.tasks (series_id, due_date) where series_id is not null;

-- 重複事項要提前幾天出現在清單的層級上（更遠的只在月曆和「重複事項」區塊看得到）
alter table todo.user_settings add column if not exists series_lead_days integer not null default 3
  check (series_lead_days between 0 and 30);

drop trigger if exists task_series_updated_at on todo.task_series;
create trigger task_series_updated_at before update on todo.task_series for each row execute function todo.set_updated_at();
drop trigger if exists series_subtasks_updated_at on todo.series_subtasks;
create trigger series_subtasks_updated_at before update on todo.series_subtasks for each row execute function todo.set_updated_at();

alter table todo.task_series     enable row level security;
alter table todo.series_subtasks enable row level security;
alter table todo.series_labels   enable row level security;

drop policy if exists "own series" on todo.task_series;
create policy "own series" on todo.task_series for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own series_subtasks" on todo.series_subtasks;
create policy "own series_subtasks" on todo.series_subtasks for all to authenticated
  using (exists (select 1 from todo.task_series s where s.id = series_id and s.user_id = (select auth.uid())))
  with check (exists (select 1 from todo.task_series s where s.id = series_id and s.user_id = (select auth.uid())));

drop policy if exists "own series_labels" on todo.series_labels;
create policy "own series_labels" on todo.series_labels for all to authenticated
  using (exists (select 1 from todo.task_series s where s.id = series_id and s.user_id = (select auth.uid())))
  with check (exists (select 1 from todo.task_series s where s.id = series_id and s.user_id = (select auth.uid()))
          and exists (select 1 from todo.labels l where l.id = label_id and l.user_id = (select auth.uid())));

grant select, insert, update, delete on todo.task_series, todo.series_subtasks, todo.series_labels to authenticated;
grant all on todo.task_series, todo.series_subtasks, todo.series_labels to service_role;

commit;
-- 讓 API 立刻認得新資料表與欄位
notify pgrst, 'reload schema';

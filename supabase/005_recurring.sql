-- =====================================================================
-- 新增：重複事項（每天／每週固定星期幾／每月固定幾號，必須設定截止日，最長半年）
-- 需要先執行過 004_labels.sql。執行一次即可；重複執行也不會出錯。
--   task_series     ：重複規則（一組一筆），也是每一次的範本（標題、備註）
--   series_subtasks ：子任務範本；offset_days = 相對於那一次到期日的天數（空白 = 無期限）
--   series_labels   ：標籤範本
--   tasks.series_id ：這筆任務是哪個重複系列的其中一次（空白 = 一般任務）
-- 建立重複事項時，會把開始到截止之間的每一次都產生成一筆 tasks。
-- =====================================================================
begin;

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

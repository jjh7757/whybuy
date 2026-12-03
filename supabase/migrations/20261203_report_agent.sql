-- 투자 습관 점수 · 근거 확인 보고서(docs/report_agent_design.md 8.1절)
-- 🔴 아직 운영 DB 에 적용하지 않았습니다. Supabase SQL 편집기에서 한 번에 실행합니다.

-- 1. 보고서 한 건(기간 하나)
create table reports (
  id          bigserial primary key,
  user_id     uuid not null references user_wallets(user_id),
  period_from date not null,
  period_to   date not null,
  status      text not null default 'running',  -- running | done | failed
  habit_score integer,                           -- 5건 미만이면 null
  score_parts jsonb,                             -- 항목별 점수
  headline    text,                              -- 머리 문단(LLM)
  created_at  timestamptz not null default now()
);
create index reports_user_idx on reports (user_id, created_at desc);

-- 2. 보고서 안 주문 한 건의 근거 확인 결과
create table report_items (
  id          bigserial primary key,
  report_id   bigint not null references reports(id) on delete cascade,
  order_id    bigint not null references orders(id),
  verdict     text,           -- confirmed | contradicted | unknown | not_checkable (매도 근거는 null)
  summary     text,
  evidence    jsonb,          -- [{source_id, url, quote}]
  tool_calls  integer not null default 0,
  checked_at  timestamptz,
  status      text not null default 'pending'  -- pending | done | failed
);
create index report_items_report_idx on report_items (report_id);
-- 8.2절 "다시 쓰기" 에서 같은 주문의 지난 판정을 찾습니다.
create index report_items_order_idx on report_items (order_id, checked_at desc);

-- 3. 저평가 근거의 매수 때 값(10절 결정 2). 못 받으면 null 이고 주문은 막지 않습니다.
alter table orders add column per_at_order numeric;  -- 주문 시점 PER
alter table orders add column pbr_at_order numeric;  -- 주문 시점 PBR

-- 4. RLS — orders 와 같게 "본인 행만"
-- 🔴 쓰기도 Route Handler 가 로그인 세션 그대로 하므로 DB 가 auth.uid() 로 한 번 더 막습니다.
--    삭제 정책은 두지 않습니다(보고서는 기록이라 화면에서 지우는 기능이 없음).
alter table reports enable row level security;
alter table report_items enable row level security;

create policy "select own reports" on reports
  for select using (auth.uid() = user_id);
create policy "insert own reports" on reports
  for insert with check (auth.uid() = user_id);
create policy "update own reports" on reports
  for update using (auth.uid() = user_id);

create policy "select own report_items" on report_items
  for select using (
    exists (select 1 from reports r where r.id = report_id and r.user_id = auth.uid())
  );
create policy "insert own report_items" on report_items
  for insert with check (
    exists (select 1 from reports r where r.id = report_id and r.user_id = auth.uid())
    and exists (select 1 from orders o where o.id = order_id and o.user_id = auth.uid())
  );
create policy "update own report_items" on report_items
  for update using (
    exists (select 1 from reports r where r.id = report_id and r.user_id = auth.uid())
  );

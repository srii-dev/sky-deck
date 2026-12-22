-- Fix for finding 9 of the 2026-11-25 dev review: the limit triggers (5 push browsers, 20 push rules, 50 watchlist
-- items) counted the user's rows without a lock, so two inserts running at the same moment could both see "room
-- left" and both succeed, ending one over the limit. Each trigger now takes a transaction-level advisory lock for
-- the user first (and for that table), so a second insert waits until the first has committed and then counts again.
-- The lock is released at the end of the transaction. Nothing else changes: same limits, same error code (23514),
-- still security invoker. pg_advisory_xact_lock and hashtextextended are in pg_catalog, which is always searched
-- even with an empty search_path.

create or replace function public.push_subscriptions_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(hashtextextended('push_subscriptions:' || new.user_id::text, 0));
    if (select count(*) from public.push_subscriptions s where s.user_id = new.user_id) >= 5 then
      raise exception 'push subscriptions are full (5 browsers)' using errcode = 'check_violation';
    end if;
    new.created_at := now();
  else
    new.created_at := old.created_at;
  end if;
  return new;
end;
$$;

create or replace function public.push_rules_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(hashtextextended('push_rules:' || new.user_id::text, 0));
    if (select count(*) from public.push_rules r where r.user_id = new.user_id) >= 20 then
      raise exception 'push rules are full (20 rules)' using errcode = 'check_violation';
    end if;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create or replace function public.enforce_watchlist_limit()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('watchlist_items:' || new.user_id::text, 0));
  if (select count(*) from public.watchlist_items w where w.user_id = new.user_id) >= 50 then
    raise exception 'watchlist is full (50 items)' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

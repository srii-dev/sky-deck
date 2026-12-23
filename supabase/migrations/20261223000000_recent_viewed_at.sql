-- The browser sends the time a flight was viewed (viewed_at), so a device whose clock runs ahead, or a hand-made
-- request, could save a time in the future. That row then stayed first in the list and was never trimmed.
-- The database now has the last word: a time later than now becomes now, and an update never moves the time back.
-- A plain "always now()" would be wrong: when somebody signs in, the app uploads flights viewed earlier on this device
-- with their real times, and the list is ordered by them.
-- Runs as the signed-in user (security invoker) and reads no other row, so row-level security is not involved.

create function public.recent_flights_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.viewed_at := least(coalesce(new.viewed_at, now()), now());
  if tg_op = 'UPDATE' then
    new.viewed_at := greatest(new.viewed_at, least(old.viewed_at, now()));
  end if;
  return new;
end;
$$;

create trigger recent_flights_before_write
  before insert or update on public.recent_flights
  for each row execute function public.recent_flights_before_write();

-- Rows saved before this migration: the trigger corrects a time in the future.
update public.recent_flights set viewed_at = now() where viewed_at > now();

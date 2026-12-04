-- A text thesis can predate finalized economics. Existing positive notionals
-- keep their constraint; no historical scan, update or table rewrite is needed.
alter table user_theses
  alter column qualifying_notional drop not null,
  add constraint user_theses_notional_or_filled_order_check check (
    qualifying_notional is not null or (
      order_id is not null and coalesce(buy_snapshot->>'basis', '') = 'filled_order'
    )
  ) not valid;

-- Existing bot grants and unattended execution never include World.
alter table telegram_trade_intents
  drop constraint if exists telegram_trade_intents_venue_check,
  add constraint telegram_trade_intents_venue_check
    check (venue in ('polymarket','limitless','kalshi') or
           (venue='world' and delivery_mode='app_handoff' and authorization_id is null and action in ('buy','sell')))
    not valid;

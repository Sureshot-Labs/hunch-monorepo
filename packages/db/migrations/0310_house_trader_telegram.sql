-- Opt-in, outbound-only operator notifications. No historical replay, market FK or backfill.
CREATE TABLE house_telegram_destinations (
  subscription_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id text NOT NULL UNIQUE,
  chat_title text NOT NULL,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_report_at timestamptz,
  delivery_status text NOT NULL DEFAULT 'ready',
  send_token uuid,
  uncertain_count integer NOT NULL DEFAULT 0
);
CREATE TABLE house_telegram_events (
  journal_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subscription_id uuid NOT NULL REFERENCES house_telegram_destinations(subscription_id) ON DELETE CASCADE,
  action_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivery_attempt uuid,
  details jsonb NOT NULL
);
CREATE INDEX house_telegram_pending ON house_telegram_events(subscription_id,journal_id) WHERE delivery_attempt IS NULL;
CREATE INDEX house_telegram_age ON house_telegram_events(recorded_at);

CREATE FUNCTION house_capture_telegram_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  added_cost text;
  added_reserve text;
  ai_choice text;
  cash_fact text := NEW.result->>'cashDeltaRaw';
  shares_fact text := NEW.result->>'fillSharesRaw';
  withdrawn_fact text := NEW.result->>'withdrawnRaw';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM house_telegram_destinations) THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' THEN
    IF cash_fact IS NOT DISTINCT FROM OLD.result->>'cashDeltaRaw' THEN cash_fact := NULL; END IF;
    IF shares_fact IS NOT DISTINCT FROM OLD.result->>'fillSharesRaw' THEN shares_fact := NULL; END IF;
    IF withdrawn_fact IS NOT DISTINCT FROM OLD.result->>'withdrawnRaw' THEN withdrawn_fact := NULL; END IF;
    IF NEW.result->>'aiChargedRaw' IS DISTINCT FROM OLD.result->>'aiChargedRaw' THEN added_cost := NEW.result->>'aiChargedRaw'; END IF;
    IF NEW.result->>'aiReservedRaw' IS DISTINCT FROM OLD.result->>'aiReservedRaw' THEN added_reserve := NEW.result->>'aiReservedRaw'; END IF;
    IF NEW.result->>'aiChoice' IS DISTINCT FROM OLD.result->>'aiChoice' THEN ai_choice := NEW.result->>'aiChoice'; END IF;
    IF NEW.state=OLD.state AND NEW.reason IS NOT DISTINCT FROM OLD.reason AND added_cost IS NULL AND added_reserve IS NULL AND ai_choice IS NULL
      AND cash_fact IS NULL AND shares_fact IS NULL AND withdrawn_fact IS NULL
      AND NEW.result->>'phase' IS NOT DISTINCT FROM OLD.result->>'phase'
      AND NEW.result->>'decisionReason' IS NOT DISTINCT FROM OLD.result->>'decisionReason'
      THEN RETURN NULL; END IF;
  END IF;
  INSERT INTO house_telegram_events(subscription_id,action_id,details)
    SELECT dest.subscription_id,NEW.id,jsonb_strip_nulls(jsonb_build_object(
      'kind',NEW.kind,'state',NEW.state,'side',NEW.outcome,'reason',coalesce(NEW.reason,NEW.result->>'aiChoiceReason',NEW.result->>'decisionReason'),
      'phase',NEW.result->>'phase','cost',added_cost,'reserved',added_reserve,'choice',ai_choice,
      'cash',cash_fact,'shares',shares_fact,'withdrawn',withdrawn_fact))
    FROM house_telegram_destinations dest ORDER BY dest.subscription_id FOR KEY SHARE OF dest;
  RETURN NULL;
END $$;
CREATE TRIGGER house_telegram_action_event AFTER INSERT OR UPDATE OF state,reason,result ON house_trader_actions
FOR EACH ROW EXECUTE FUNCTION house_capture_telegram_event();

CREATE FUNCTION house_capture_telegram_control() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.active IS DISTINCT FROM OLD.active OR NEW.revision<>OLD.revision OR NEW.settings IS DISTINCT FROM OLD.settings THEN
    INSERT INTO house_telegram_events(subscription_id,details)
      SELECT dest.subscription_id,jsonb_build_object('kind','strategy','state',CASE WHEN NEW.active<>OLD.active THEN
        CASE WHEN NEW.active THEN 'started' ELSE 'paused' END WHEN NEW.revision<>OLD.revision THEN 'saved' ELSE 'decision_memory_cleared' END)
      FROM house_telegram_destinations dest ORDER BY dest.subscription_id FOR KEY SHARE OF dest;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER house_telegram_control_event AFTER UPDATE OF active,settings,revision ON house_trader_account
FOR EACH ROW EXECUTE FUNCTION house_capture_telegram_control();

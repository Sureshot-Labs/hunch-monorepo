import type { TelegramSendMessageInput } from "./signal-bot-contracts.js";

export type JournalEntry = {
  recorded_at: Date;
  details: Record<string, string>;
  action_id: string | null;
};

export type NoticeFacts = {
  id: string;
  event_title?: string | null;
  market_title?: string | null;
  side_label?: string | null;
  outcomes?: unknown;
  signal_title?: string | null;
  ai_cost?: string | null;
  ai_choice?: string | null;
  decision_reason?: string | null;
  entry_cash?: string | null;
  entry_shares?: string | null;
};

const obj = (x: unknown): Record<string, unknown> =>
  x && typeof x === "object" ? (x as Record<string, unknown>) : {};
function clean(x: unknown, limit: number) {
  if (typeof x !== "string") return "";
  const s = x.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ").trim();
  return s.length <= limit
    ? s
    : s
        .slice(0, limit - 1)
        .replace(/[\uD800-\uDBFF]$/, "")
        .trimEnd() + "…";
}

function outcome(f: NoticeFacts | undefined, side: unknown) {
  if (side !== "YES" && side !== "NO") return "";
  const frozen = clean(f?.side_label, 55);
  if (frozen && !/^(yes|no)$/i.test(frozen)) return frozen;
  // Polymarket's two outcomes are in YES, NO token order. SQL checks the
  // selected token before exposing these mutable catalog labels.
  try {
    const labels =
      typeof f?.outcomes === "string" ? JSON.parse(f.outcomes) : f?.outcomes;
    if (
      Array.isArray(labels) &&
      labels.length === 2 &&
      labels.every((x) => typeof x === "string" && x.trim())
    ) {
      const label = clean(labels[side === "YES" ? 0 : 1], 55);
      if (label && !/^(yes|no)$/i.test(label)) return label;
    }
  } catch {
    /* Missing labels are not evidence of which team was picked. */
  }
  return side === "YES" ? "Yes" : "No";
}

function market(f: NoticeFacts | undefined, side: unknown, fallback?: unknown) {
  const event = clean(f?.event_title, 115);
  const title = clean(f?.market_title || fallback, 90);
  const label = outcome(f, side);
  const winner = /^(match winner|moneyline|winner)$/i.test(title);
  const binary = label === "Yes" || label === "No";
  const specific = title && title !== event && title !== label && !winner;
  if (binary && specific && event && title.length <= 45) {
    return { pick: label === "Yes" ? title : "No on " + title, context: event };
  }
  const context =
    event && specific ? clean(event + " · " + title, 150) : event || title;
  return { pick: label, context };
}

function units(x: unknown) {
  return typeof x === "string" && /^-?\d{1,24}$/.test(x) ? BigInt(x) : null;
}
function decimal(n: bigint, places: number) {
  const digits = n.toString().padStart(places + 1, "0");
  return digits.slice(0, -places) + "." + digits.slice(-places);
}
function money(n: bigint | null, signed = false) {
  if (n === null) return "n/a";
  const abs = n < 0n ? -n : n;
  if (abs > 0n && abs < 5000n)
    return n < 0n ? "loss <0.01" : signed ? "gain <0.01" : "<0.01";
  const amount = decimal((abs + 5000n) / 10000n, 2);
  return (n < 0n ? "−" : signed && n > 0n ? "+" : "") + amount;
}
function gasAmount(n: bigint | null) {
  if (n === null || n < 0n) return "n/a";
  if (n === 0n) return "0";
  if (n < 10n ** 14n) return "<0.0001";
  return decimal((n + 5n * 10n ** 13n) / 10n ** 14n, 4).replace(/\.?0+$/, "");
}

const reasons = new Map(
  Object.entries({
    opposing_evidence: "AI found evidence against this pick.",
    price: "The price wasn’t attractive enough.",
    risk: "The risk was too high.",
    insufficient_evidence: "Not enough evidence to act.",
    signal: "The signal met the strategy rules.",
    price_moved: "The price moved beyond the entry limit.",
    ai_entry_quote_changed: "The buy price changed after the AI review.",
    signal_source_unverified:
      "Couldn’t verify the source wallet’s current position.",
    signal_source_reduced:
      "Current source wallet support is too low or offset by the other side.",
    ai_entry_edge_unconfirmed: "The AI didn’t justify an edge after fees.",
    ai_exit_quote_changed: "The sell price changed after the AI review.",
    invalid_or_expired_quote: "No valid price was available.",
    stale_orderbook: "The price was out of date.",
    no_liquidity: "Not enough orders to fill the trade.",
    missing_top_of_book: "No current price was available.",
    invalid_orderbook: "The exchange prices couldn’t be verified.",
    fee_unavailable: "Couldn’t verify the trading fee.",
    amount_too_small: "Below the exchange minimum.",
    exact_price_grid: "No order fits this budget at the exact price.",
    budget_including_fees: "No valid order fits the budget including fees.",
    no_executable_size: "No order fit the budget at this price.",
    market_not_accepting_orders: "The market isn’t taking orders.",
    preflight_unavailable: "The trade checks couldn’t be completed.",
    venue_disabled: "Trading is disabled on this exchange.",
    wallet_setup_pending: "The trading wallet isn’t ready yet.",
    venue_balance_sync_unavailable: "Couldn’t verify the exchange balance.",
    exit_threshold_not_met: "The exit rule no longer applied.",
    exit_trigger_changed: "The exit conditions changed.",
    manual_confirmation_expired: "The confirmation expired.",
    sell_quote_unavailable: "No reliable sell price was available.",
    strategy_changed_or_paused: "The strategy changed or trading was paused.",
    signal_expired: "The signal was too old.",
    signal_or_instrument_inactive:
      "The signal or market could not be verified.",
    market_outside_close_window:
      "The market closes outside the allowed time range.",
    category_filtered: "This category is switched off.",
    insufficient_unreserved_pusd: "Not enough available cash.",
    position_open: "Already holding this market.",
    outstanding_submission: "Another order is still pending.",
    daily_limit: "Daily buying limit reached.",
    capital_limit: "Total exposure limit reached.",
    order_limit: "Above the limit for one order.",
    event_limit: "Exposure limit for this event reached.",
    ai_budget_or_claim_unavailable: "Could not reserve the AI review budget.",
    ai_size_outside_limits: "The suggested amount was outside the limits.",
    ai_exit_outside_limits: "The suggested sale was outside the limits.",
    ai_response_unavailable: "No usable AI decision came back.",
    ai_rate_limited: "The AI provider was busy.",
    ai_provider_rejected: "The AI provider declined the request.",
    ai_key_unavailable: "AI review was unavailable.",
    ai_strategy_changed: "The strategy changed before AI review.",
    redeem_unavailable: "The payout couldn’t be checked.",
    redeem_position_balance_differs: "The position balance needs a check.",
    redeem_has_untracked_sibling_balance:
      "The wallet holds an untracked opposite position.",
    redeem_payout_unknown: "The payout isn’t confirmed yet.",
    venue_no_fill: "The order didn’t fill.",
    venue_definitive_rejection: "The exchange rejected the order.",
    stop_loss: "The stop-loss level was reached.",
    take_profit: "The take-profit level was reached.",
    trailing_stop: "The price fell back from its peak.",
    manual_sell: "An admin requested this sale.",
    confirm_preview: "Confirm the details in the admin panel.",
    treasury_step_needs_polygon_gas: "The withdrawal needs POL for gas.",
  }),
);

export function visibleHouseEvent({ details: d }: JournalEntry) {
  if (d.kind === "strategy" || d.state === "review") return true;
  if (d.state === "submitted")
    return /review|unproven|requires_reconciliation|needs_polygon_gas|conflicts|preview_changed/.test(
      d.reason ?? "",
    );
  if (d.state === "skipped") {
    // The automatic settlement check can repeat every five minutes.
    // Waiting for finality isn't a new decision or a failed trade.
    return !(
      d.kind === "redeem" &&
      [
        "nothing_to_redeem",
        "position_not_redeemable",
        "redeem_zero_not_finalized",
      ].includes(d.reason)
    );
  }
  // A buy changes from filled to done when the separate exit is booked.
  // Never report that housekeeping transition as a second fill or profit.
  if (d.kind === "buy") return d.state === "filled" && d.cash != null;
  return d.state === "done";
}

function why(d: JournalEntry["details"], f?: NoticeFacts) {
  // The journal can carry the model's earlier preference even when a
  // mandatory exit superseded it. Only a fill uses the submitted reason.
  const reason =
    d.cash != null && d.state !== "skipped"
      ? f?.decision_reason || d.reason
      : d.reason;
  if (reason === "supports_signal") return "AI agreed with the signal.";
  if (
    d.kind === "sell" &&
    f?.ai_choice === "sell" &&
    reason === "opposing_evidence"
  )
    return "AI found evidence against the position.";
  return (
    reasons.get(reason) ??
    (d.state === "skipped" ? "No trade. See Activity for details." : "")
  );
}

function dollars(n: bigint) {
  return n > 0n && n < 10000n ? "<$0.01" : "$" + money(n);
}

function activity(e: JournalEntry, f?: NoticeFacts) {
  const d = e.details;
  const { pick, context } = market(f, d.side);
  const at = e.recorded_at.toISOString();
  const time = at.slice(11, 16) + " UTC";
  const card = (title: string, ...lines: (string | undefined)[]) => ({
    title,
    time,
    lines: lines.filter(Boolean) as string[],
  });
  if (d.kind === "strategy") {
    const labels: Record<string, string> = {
      started: "▶️ Trading started",
      paused: "⏸ Trading paused",
      saved: "⚙️ Strategy saved",
      decision_memory_cleared: "🧹 AI history cleared",
    };
    return card(labels[d.state] ?? "⚙️ Strategy updated");
  }
  const action =
    (
      {
        buy: "Buy",
        sell: "Sale",
        withdraw: "Withdrawal",
        setup: "Wallet setup",
        redeem: "Settlement",
      } as Record<string, string>
    )[d.kind] ?? "Action";
  const named = (label: string) => (pick ? label + " · " + pick : label);
  if (d.state === "review" || d.state === "submitted") {
    return card(
      named("⚠️ " + action + " needs attention"),
      context,
      reasons.get(d.reason) ??
        "Not confirmed. Check Activity before trying again.",
    );
  }
  const charge = units(d.cost ?? f?.ai_cost);
  const ai =
    charge !== null && charge > 0n ? "AI cost: " + dollars(charge) : "";
  const reason = why(d, f);
  if (d.state === "skipped") {
    const hold = d.kind === "sell" && (d.choice ?? f?.ai_choice) === "hold";
    const title = hold
      ? "⏸ Held"
      : d.kind === "buy"
        ? "⏭ Skipped"
        : "⏭ " + action + " skipped";
    return card(named(title), context, reason, ai);
  }
  if (d.kind === "setup") return card("✅ Wallet setup complete");
  if (d.kind === "withdraw")
    return card(
      "✅ Withdrawal complete",
      "Sent " + money(units(d.withdrawn)) + " pUSD",
    );
  const cash = units(d.cash),
    shares = units(d.shares);
  if (d.kind === "buy") {
    const paid = cash !== null && cash < 0n ? -cash : null;
    const sharesText =
      shares !== null && shares > 0n ? " · " + money(shares) + " shares" : "";
    const signal = clean(f?.signal_title, 105);
    return card(
      named("🟢 Bought"),
      context,
      "Spent " + money(paid) + " pUSD" + sharesText,
      reason,
      signal ? "Signal: " + signal : "",
      ai,
    );
  }
  const basis = units(f?.entry_cash),
    original = units(f?.entry_shares);
  const proceeds = cash !== null && cash >= 0n ? cash : null;
  // Match housePortfolioTotalsSql: allocate only this exit's share of the
  // original debit. A missing lot is unknown, not zero cost or zero P&L.
  const cost =
    basis !== null &&
    basis < 0n &&
    original !== null &&
    shares !== null &&
    shares > 0n &&
    shares <= original
      ? (-basis * shares) / original
      : null;
  const pnl = cost !== null && proceeds !== null ? proceeds - cost : null;
  const result = d.kind === "sell" ? "Sold" : "Settled";
  return card(
    named(
      (pnl === null || pnl === 0n ? "⚪" : pnl > 0n ? "🟢" : "🔴") +
        " " +
        result,
    ),
    context,
    (cost !== null ? "Cost " + money(cost) + " → " : "") +
      "Received " +
      money(proceeds) +
      " pUSD",
    "Realized P&L: " + money(pnl, true) + " pUSD",
    d.kind === "sell" ? reason : "",
    ai,
  );
}

function portfolio(
  snapshot: unknown,
  active: boolean,
  facts: Map<string, NoticeFacts>,
  now: number,
) {
  const s = obj(snapshot),
    v = obj(s.valuation);
  const positions = Array.isArray(s.positions) ? s.positions.map(obj) : [];
  const stamp = Date.parse(String(s.asOf));
  const time = Number.isFinite(stamp)
    ? new Date(stamp).toLocaleString("en-GB", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZone: "UTC",
      }) + " UTC"
    : "Snapshot unavailable";
  const realized =
    typeof s.pnlUsd === "string" && /^-?\d{1,18}(\.\d{1,6})?$/.test(s.pnlUsd)
      ? BigInt(
          s.pnlUsd.split(".")[0] +
            (s.pnlUsd.split(".")[1] ?? "").padEnd(6, "0"),
        )
      : null;
  const count = Number.isSafeInteger(v.openPositions)
    ? Number(v.openPositions)
    : null;
  const marked =
    Date.parse(String(v.validUntil)) > now &&
    count !== null &&
    count === v.valuedPositions;
  const committed = units(s.reservedRaw),
    ai = units(s.aiChargedRaw),
    pending = units(s.aiUnconfirmedRaw);
  const gas = units(s.controllerPolRaw);
  const lines = [
    "Cash: " + money(units(s.pusdRaw)) + " pUSD",
    "Realized P&L: " + money(realized, true) + " pUSD",
    count === 0 && !positions.length
      ? "No open positions"
      : "Est. open P&L: " +
        money(marked ? units(v.pnlRaw) : null, true) +
        " pUSD",
    ...positions.slice(0, 5).map((p) => {
      const mark = obj(p.valuation);
      const { pick, context } = market(
        facts.get(String(p.id)),
        p.side,
        p.title,
      );
      const open =
        p.balanceUnavailable !== true &&
        Date.parse(String(mark.validUntil)) > now
          ? units(mark.pnlRaw)
          : null;
      return (
        "• " +
        [pick, context, money(open, true) + " pUSD"].filter(Boolean).join(" · ")
      );
    }),
    (count ?? positions.length) > Math.min(5, positions.length)
      ? "See all positions in the admin panel"
      : "",
    committed !== null && committed > 0n
      ? "Committed: " + money(committed) + " pUSD"
      : "",
    ai === null ? "\nAI spend: n/a" : "\nAI spend (all time): " + dollars(ai),
    pending !== null && pending > 0n
      ? "Unconfirmed AI cost: " + dollars(pending)
      : "",
    "Withdrawal gas: " + gasAmount(gas) + " POL",
  ].filter(Boolean);
  return {
    title: "📊 House Trader · " + (active ? "Running" : "Paused"),
    time,
    lines,
  };
}

export function houseNotice(
  events: JournalEntry[],
  snapshot: unknown,
  active: boolean,
  facts = new Map<string, NoticeFacts>(),
  now = Date.now(),
) {
  const cards = events.length
    ? events.map((e) => activity(e, facts.get(e.action_id ?? "")))
    : [portfolio(snapshot, active, facts, now)];
  let text = "";
  const entities: NonNullable<TelegramSendMessageInput["entities"]> = [];
  // Telegram's offsets and JS string lengths both count UTF-16 code units.
  // Titles and research text are literal, never parsed as Markdown/HTML.
  function bold(s: string) {
    entities.push({ type: "bold", offset: text.length, length: s.length });
    text += s;
  }
  for (const card of cards) {
    if (text) text += "\n\n";
    const start = text.length;
    bold(card.title);
    if (card.time)
      text += events.length ? "  ·  " + card.time : "\n" + card.time + "\n";
    for (const line of card.lines) {
      // Up to 8 rows per claim. Trim optional commentary, not later events.
      const left = (events.length ? 490 : 3900) - (text.length - start) - 1;
      if (left < 2) break;
      text += "\n";
      const part = line.length > left ? clean(line, left) : line;
      if (/^(Cash:|Realized P&L:|Spent |Sent )/.test(line)) bold(part);
      else text += part;
    }
  }
  // The shared Hunch bot also sends personal notifications. Identify the
  // account once so a house trade can't be mistaken for the reader's own.
  if (events.length) text += "\n\nHouse Trader";
  return { text, entities };
}

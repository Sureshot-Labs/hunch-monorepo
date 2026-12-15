export const activeBookSql = `
 m.venue='world' and m.status='ACTIVE' and m.metadata->>'status'='active'
 and (m.close_time is null or m.close_time > now())
 and (m.open_time is null or m.open_time <= now())
 and m.token_yes is not null and m.token_no is not null`;

export const visibleTopSql = `(m.venue <> 'world' or ((${activeBookSql}) and ts>=now()-interval '75 seconds'))`;

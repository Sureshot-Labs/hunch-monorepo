export const RENEW_MAP_SIGNAL_LEASE = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("EXPIRE", KEYS[1], ARGV[2])
for i=2,#KEYS do
  if redis.call("HGET", KEYS[i], "runnerRunId") == ARGV[1] and redis.call("HGET", KEYS[i], "state") == "running" then
    redis.call("EXPIRE", KEYS[i], ARGV[2])
  end
end
return 1
`;

-- Fixed-window rate limit for the client IP and the user in ONE round trip.
-- KEYS[1] ip counter  KEYS[2] user counter  ARGV[1] ttl seconds
-- Returns {ipCount, userCount}. EXPIRE is set only when a counter is created.
local ip = redis.call('INCR', KEYS[1])
if ip == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
local u = redis.call('INCR', KEYS[2])
if u == 1 then redis.call('EXPIRE', KEYS[2], ARGV[1]) end
return {ip, u}

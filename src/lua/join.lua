-- Sold out? Get in line. ONE round trip instead of four Redis commands, which matters when
-- a stampede of losers all take this path.
--
-- A line only makes sense while a unit COULD still come free, i.e. someone holds an unpaid
-- cart. When stock is 0 and nobody holds a cart, every unit is permanently sold, so there is
-- nothing to wait for and nobody is queued ("line closed").
--
-- KEYS[1] waitlist zset   KEYS[2] user->reservation key   KEYS[3] expiries zset   KEYS[4] stock
-- ARGV[1] userId  ARGV[2] cap  ARGV[3] score (arrival order)
-- Returns {code, fresh}: code -3 line closed (all sold for good) | -2 caller already holds a unit | -1 line is full
--          | >=1 position in line   (idempotent: someone already in line keeps their place)
--          fresh = 1 only when THIS call put the customer in line (so the audit log records it once)

if redis.call('EXISTS', KEYS[2]) == 1 then return {-2, 0} end

local rank = redis.call('ZRANK', KEYS[1], ARGV[1])
if rank then return {rank + 1, 0} end

local stock = tonumber(redis.call('GET', KEYS[4]) or '0')
if stock <= 0 and redis.call('ZCARD', KEYS[3]) == 0 then return {-3, 0} end

if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return {-1, 0} end

redis.call('ZADD', KEYS[1], ARGV[3], ARGV[1])
return {redis.call('ZRANK', KEYS[1], ARGV[1]) + 1, 1}

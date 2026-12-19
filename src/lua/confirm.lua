-- Turn a HELD reservation into a sold unit after payment success.
-- A confirmed unit is never returned to stock.
--
-- If that was the LAST unpaid cart and stock is 0, every unit is now sold for good: nobody in
-- the waiting line can ever get one, so the line is closed in the same atomic step: the whole
-- waitlist is moved to KEYS[5] (RENAME), and the caller reads that key to tell each customer.
--
-- KEYS[1] reservation hash  KEYS[2] expiries zset  KEYS[3] stock  KEYS[4] waitlist zset
-- KEYS[5] closed-line zset (where a closed waitlist is parked for notification)
-- ARGV[1] reservationId
-- Returns {code, closedCount}
--   code: 1 confirmed now | 2 already confirmed | 0 not HELD (expired/cancelled -> refund)

local status = redis.call('HGET', KEYS[1], 'status')
if status == 'CONFIRMED' then return {2, 0} end
if status ~= 'HELD' then return {0, 0} end

redis.call('HSET', KEYS[1], 'status', 'CONFIRMED')
redis.call('ZREM', KEYS[2], ARGV[1])

local closed = 0
local stock = tonumber(redis.call('GET', KEYS[3]) or '-1')
if stock == 0 and redis.call('ZCARD', KEYS[2]) == 0 then
  closed = redis.call('ZCARD', KEYS[4])
  if closed > 0 then
    redis.call('RENAME', KEYS[4], KEYS[5])
    redis.call('EXPIRE', KEYS[5], 3600)   -- never lingers, even if the caller crashes before notifying
  end
end
return {1, closed}

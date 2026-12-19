-- Free a HELD unit (hold expired or user cancelled) and, in the SAME atomic step, hand it
-- to the next customer on the waitlist. The unit never touches the public stock counter
-- while someone is waiting, so nobody can jump the queue.
--
-- Idempotent: only a HELD reservation can be released, so a unit is never freed twice.
--
-- KEYS[1] stock  KEYS[2] reservation hash  KEYS[3] expiries zset  KEYS[4] waitlist zset
-- ARGV[1] reservationId   ARGV[2] newStatus (EXPIRED|CANCELLED)   ARGV[3] userKeyPrefix
-- ARGV[4] nextReservationId (pre-generated, used only if someone is promoted)
-- ARGV[5] holdTtlMs   ARGV[6] reservationKeyPrefix   ARGV[7] nowMs-or-0 (0 = Redis TIME)
-- Returns {released, promotedUserId, promotedReservationId, promotedExpiresAt, releasedUserId}

local status = redis.call('HGET', KEYS[2], 'status')
if status ~= 'HELD' then return {0, '', '', '0', ''} end

local now = tonumber(ARGV[7])
if not now or now == 0 then
  local t = redis.call('TIME')
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end

local userId = redis.call('HGET', KEYS[2], 'userId')
redis.call('HSET', KEYS[2], 'status', ARGV[2])
redis.call('ZREM', KEYS[3], ARGV[1])
redis.call('DEL', ARGV[3] .. userId)
redis.call('EXPIRE', KEYS[2], 86400)

-- Next in line (first come, first served). Skip anyone who already holds a unit.
while true do
  local nxt = redis.call('ZPOPMIN', KEYS[4])
  if #nxt == 0 then break end
  local uid = nxt[1]
  if redis.call('EXISTS', ARGV[3] .. uid) == 0 then
    local expiresAt = string.format('%.0f', now + tonumber(ARGV[5]))
    redis.call('SET', ARGV[3] .. uid, ARGV[4])
    redis.call('HMSET', ARGV[6] .. ARGV[4],
      'id', ARGV[4], 'userId', uid, 'status', 'HELD',
      'expiresAt', expiresAt, 'createdAt', string.format('%.0f', now))
    redis.call('ZADD', KEYS[3], expiresAt, ARGV[4])
    return {1, uid, ARGV[4], expiresAt, userId}   -- unit transferred straight to the waiting customer
  end
end

redis.call('INCR', KEYS[1])               -- nobody waiting: back to public stock
return {1, '', '', '0', userId}

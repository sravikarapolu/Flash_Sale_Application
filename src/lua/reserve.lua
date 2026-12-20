-- Atomic reserve: sale-window check + one-per-user + stock check + decrement + hold.
-- Redis runs the whole script as ONE uninterruptible step, so 20 (or 20,000) concurrent
-- callers are serialised here and stock can never go below zero.
--
-- Time comes from REDIS (one clock for every API replica), so the 12:00:00 opening is the
-- same instant everywhere. ARGV[4] may pass a clock for tests; '0' means "use Redis TIME".
--
-- KEYS[1] stock counter      KEYS[2] sale window hash   KEYS[3] user->reservation key
-- KEYS[4] reservation hash   KEYS[5] expiries zset      KEYS[6] waitlist zset
-- ARGV[1] reservationId  ARGV[2] userId  ARGV[3] holdTtlMs  ARGV[4] nowMs-or-0
--
-- Returns {code, reservationId, expiresAtMs[, seq]}  (seq = Redis's own decision counter, only when reserved):
--   1 reserved | 2 user already holds one | 0 sold out | 4 sale not started | 5 sale ended

local now = tonumber(ARGV[4])
if not now or now == 0 then
  local t = redis.call('TIME')
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end

local sale    = redis.call('HMGET', KEYS[2], 'startAt', 'endAt')
local startAt = tonumber(sale[1])
local endAt   = tonumber(sale[2])

if startAt and now < startAt then return {4, '', '0'} end
if endAt and endAt > 0 and now > endAt then return {5, '', '0'} end

local existing = redis.call('GET', KEYS[3])
if existing then return {2, existing, '0'} end

local stock = tonumber(redis.call('GET', KEYS[1]) or '0')
if stock <= 0 then return {0, '', '0'} end

local expiresAt = string.format('%.0f', now + tonumber(ARGV[3]))
redis.call('DECR', KEYS[1])
redis.call('SET', KEYS[3], ARGV[1])
redis.call('HMSET', KEYS[4],
  'id', ARGV[1], 'userId', ARGV[2], 'status', 'HELD',
  'expiresAt', expiresAt, 'createdAt', string.format('%.0f', now))
redis.call('ZADD', KEYS[5], expiresAt, ARGV[1])
redis.call('ZREM', KEYS[6], ARGV[2])      -- got one: no longer waiting
local seq = redis.call('HINCRBY', KEYS[2], 'seq', 1)   -- the true order of decisions, for the audit log
return {1, ARGV[1], expiresAt, tostring(seq)}

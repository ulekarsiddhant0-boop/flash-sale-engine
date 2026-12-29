-- Atomic compensation script executed when MongoDB order processing fails permanently.
-- KEYS[1]: product:<id>:stock
-- KEYS[2]: product:<id>:sold_out
-- KEYS[3]: idempotency:<key>
-- ARGV[1]: quantity (positive integer)
-- ARGV[2]: orderId
-- ARGV[3]: idempotency TTL in seconds

local qty = tonumber(ARGV[1])
local newStock = redis.call("INCRBY", KEYS[1], qty)
if newStock > 0 then
  redis.call("DEL", KEYS[2])
end
redis.call("SET", KEYS[3], "FAILED:" .. ARGV[2], "EX", tonumber(ARGV[3]))
return { "RELEASED", tostring(newStock) }

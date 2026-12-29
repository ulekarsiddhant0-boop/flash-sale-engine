-- Atomic flash-sale stock reservation with built-in idempotency guard.
-- KEYS[1]: product:<id>:stock
-- KEYS[2]: product:<id>:sold_out
-- KEYS[3]: idempotency:<key>
-- ARGV[1]: quantity (positive integer)
-- ARGV[2]: orderId
-- ARGV[3]: idempotency TTL in seconds
--
-- Return array:
--   { "RESERVED",  remainingStock, orderId }
--   { "DUPLICATE", existingValue,  "" }
--   { "SOLD_OUT",  currentStock,   "" }
--   { "MISSING",   "0",            "" }

local existing = redis.call("GET", KEYS[3])
if existing then
  return { "DUPLICATE", existing, "" }
end

local rawStock = redis.call("GET", KEYS[1])
if not rawStock then
  return { "MISSING", "0", "" }
end

local stock = tonumber(rawStock)
local qty = tonumber(ARGV[1])
if not stock or not qty or qty <= 0 then
  return { "SOLD_OUT", tostring(stock or 0), "" }
end

if stock < qty then
  if stock <= 0 then
    redis.call("SET", KEYS[2], "true")
  end
  return { "SOLD_OUT", tostring(stock), "" }
end

local remaining = redis.call("DECRBY", KEYS[1], qty)
if remaining <= 0 then
  redis.call("SET", KEYS[2], "true")
end

redis.call("SET", KEYS[3], "QUEUED:" .. ARGV[2], "EX", tonumber(ARGV[3]))
return { "RESERVED", tostring(remaining), ARGV[2] }

const fs = require("fs");
const path = require("path");
const Redis = require("ioredis");

const RESERVE_LUA = fs.readFileSync(path.join(__dirname, "..", "lua", "reserveStock.lua"), "utf8");
const RELEASE_LUA = fs.readFileSync(path.join(__dirname, "..", "lua", "releaseStock.lua"), "utf8");

let sharedClient = null;

function createRedisClient(url, overrides = {}) {
  const redisUrl = url || process.env.REDIS_URL || "redis://127.0.0.1:6379";
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: null, // required by BullMQ
    enableReadyCheck: true,
    ...overrides,
  });
  client.defineCommand("reserveStock", { numberOfKeys: 3, lua: RESERVE_LUA });
  client.defineCommand("releaseStock", { numberOfKeys: 3, lua: RELEASE_LUA });
  return client;
}

function getRedisClient() {
  if (!sharedClient) {
    sharedClient = createRedisClient();
  }
  return sharedClient;
}

async function closeRedisClient() {
  if (sharedClient) {
    const client = sharedClient;
    sharedClient = null;
    await client.quit();
  }
}

module.exports = {
  RESERVE_LUA,
  RELEASE_LUA,
  createRedisClient,
  getRedisClient,
  closeRedisClient,
};

const { Queue } = require("bullmq");
const { getRedisClient } = require("../config/redis");

const ORDER_QUEUE_NAME = "flash-orders";
let orderQueue = null;

function getOrderQueue() {
  if (!orderQueue) {
    orderQueue = new Queue(ORDER_QUEUE_NAME, {
      connection: getRedisClient(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 150 },
        removeOnComplete: { age: 3600, count: 1000 },
        removeOnFail: { age: 86400, count: 500 },
      },
    });
  }
  return orderQueue;
}

async function closeOrderQueue() {
  if (orderQueue) {
    const q = orderQueue;
    orderQueue = null;
    await q.close();
  }
}

module.exports = { ORDER_QUEUE_NAME, getOrderQueue, closeOrderQueue };

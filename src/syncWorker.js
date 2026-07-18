const axios = require('axios');
const fs = require('fs');
const config = require('./config');
const logger = require('./logger');
const queue = require('./queue');

let isRunning = false;
let backoffUntil = 0;

async function processQueue() {
  if (isRunning) return;
  if (Date.now() < backoffUntil) return; // In backoff cooldown

  isRunning = true;

  try {
    const packets = queue.getQueuedPackets();
    if (packets.length === 0) {
      isRunning = false;
      return;
    }

    logger.info(`Starting sync cycle for ${packets.length} buffered packets...`);

    for (const packetMeta of packets) {
      // 1. Lock packet for active sync process
      const processingMeta = queue.transitionToProcessing(packetMeta);
      if (!processingMeta) {
        // Skip if lock fails
        continue;
      }

      // Read packet content
      let packetContent;
      try {
        const fileContent = fs.readFileSync(processingMeta.filePath, 'utf8');
        packetContent = JSON.parse(fileContent);
      } catch (err) {
        logger.error(`Failed to read packet file ${processingMeta.filename}: ${err.message}. Removing corrupted packet.`);
        try { fs.unlinkSync(processingMeta.filePath); } catch (e) {}
        continue;
      }

      // Build target HTTPS URL
      const targetUrl = new URL(packetContent.path, config.CLOUD_URL);
      Object.keys(packetContent.queryParams).forEach(key => {
        targetUrl.searchParams.append(key, packetContent.queryParams[key]);
      });

      // Maintain retry log inside packet meta
      packetContent.retryCount = (packetContent.retryCount || 0) + 1;
      try {
        fs.writeFileSync(processingMeta.filePath, JSON.stringify(packetContent, null, 2), 'utf8');
      } catch (e) {}

      logger.info(`Forwarding packet ${packetContent.packetId} (Attempt ${packetContent.retryCount}/${config.RETRY_LIMIT}) to WorkPulse...`);

      let syncSuccess = false;
      try {
        const response = await axios({
          method: packetContent.method,
          url: targetUrl.toString(),
          headers: packetContent.headers,
          data: packetContent.body,
          timeout: config.AXIOS_TIMEOUT_MS
        });

        if (response.status === 200) {
          logger.info(`Successfully synced packet ${packetContent.packetId} to cloud.`);
          queue.completePacket(processingMeta);
          syncSuccess = true;
        } else {
          throw new Error(`Cloud returned status code: ${response.status}`);
        }
      } catch (err) {
        const errorMsg = err.response ? `HTTP ${err.response.status}` : err.message;
        logger.error(`Sync failed for packet ${packetContent.packetId}: ${errorMsg}`);

        // Handle retry limit expiration
        if (packetContent.retryCount >= config.RETRY_LIMIT) {
          logger.error(`Packet ${packetContent.packetId} exceeded maximum retry limit of ${config.RETRY_LIMIT}. Preserving failed status.`);
          queue.transitionToFailed(processingMeta);
        } else {
          // Put back in failed state for next attempt cycle
          queue.transitionToFailed(processingMeta);
        }

        // Set backoff timer to avoid spamming Vercel/CPU when network is down
        backoffUntil = Date.now() + config.BACKOFF_TIME_MS;
        logger.warn(`Sync worker entering backoff cooldown until ${new Date(backoffUntil).toISOString()}`);
        break; // Break the batch loop immediately to enforce strict FIFO ordering
      }
    }
  } catch (err) {
    logger.error(`Sync loop cycle encountered unexpected error: ${err.message}`);
  } finally {
    isRunning = false;
  }
}

function startSyncWorker() {
  logger.info(`Starting background sync daemon. Sync interval: ${config.SYNC_INTERVAL_MS}ms.`);
  setInterval(processQueue, config.SYNC_INTERVAL_MS);
}

module.exports = {
  startSyncWorker,
  triggerSync: () => {
    // Run async sync on request
    processQueue().catch(() => {});
  }
};

const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('./logger');

// Ensure queue directories exist
if (!fs.existsSync(config.QUEUE_DIR)) {
  fs.mkdirSync(config.QUEUE_DIR, { recursive: true });
}

/**
 * Recovers the queue on startup by restoring orphaned processing/tmp packets back to pending status.
 */
function recoverQueue() {
  logger.info('Starting queue recovery checks...');
  let dir;
  try {
    dir = fs.opendirSync(config.QUEUE_DIR);
    let recoveredCount = 0;
    let entry;

    while ((entry = dir.readSync()) !== null) {
      if (!entry.isFile()) continue;
      const file = entry.name;
      const filePath = path.join(config.QUEUE_DIR, file);

      // Clean up leftover temp files
      if (file.endsWith('.tmp')) {
        try {
          fs.unlinkSync(filePath);
          logger.info(`Cleaned up orphaned temp file: ${file}`);
        } catch (e) {
          logger.error(`Failed to delete temp file ${file}: ${e.message}`);
        }
        continue;
      }

      // Restore processing files back to pending
      if (file.endsWith('.processing.json')) {
        const newName = file.replace('.processing.json', '.pending.json');
        const newPath = path.join(config.QUEUE_DIR, newName);
        try {
          fs.renameSync(filePath, newPath);
          recoveredCount++;
          logger.info(`Recovered processing packet back to pending: ${file} -> ${newName}`);
        } catch (err) {
          logger.error(`Failed to recover file ${file}: ${err.message}`);
        }
      }
    }

    logger.info(`Queue recovery complete. Recovered ${recoveredCount} packets.`);
  } catch (err) {
    logger.error(`Error during queue recovery: ${err.message}`);
  } finally {
    if (dir) {
      try { dir.closeSync(); } catch (e) {}
    }
  }
}

/**
 * Atomically writes a packet payload to the offline queue folder using a temp-and-rename mechanism.
 */
function enqueuePacket(packetData) {
  const packetId = packetData.packetId;
  const timestamp = Date.now();
  
  // Naming format: <timestamp>-<packetId>.<status>.json
  const tempFile = path.join(config.QUEUE_DIR, `${packetId}.tmp`);
  const finalFile = path.join(config.QUEUE_DIR, `${timestamp}-${packetId}.pending.json`);

  try {
    // 1. Write payload atomically to local temp file
    fs.writeFileSync(tempFile, JSON.stringify(packetData, null, 2), 'utf8');
    
    // 2. Atomically rename temp file to the final pending folder slot
    fs.renameSync(tempFile, finalFile);
    
    logger.info(`Successfully buffered packet to queue: ${path.basename(finalFile)}`, { packetId });
    return true;
  } catch (err) {
    logger.error(`Failed atomic queue write for packet ${packetId}: ${err.message}`);
    // Clean up temp file if write fails midway
    try {
      if (fs.existsSync(tempFile)) {
        fs.unlinkSync(tempFile);
      }
    } catch (e) {}
    return false;
  }
}

/**
 * Gets the list of queued packets sorted chronologically (FIFO), bounded to a processing limit to avoid OOM or high latency.
 */
function getQueuedPackets(limit = 100) {
  const list = [];
  let dir;
  try {
    dir = fs.opendirSync(config.QUEUE_DIR);
    let entry;
    while ((entry = dir.readSync()) !== null) {
      if (entry.isFile() && (entry.name.endsWith('.pending.json') || entry.name.endsWith('.failed.json'))) {
        const file = entry.name;
        const parts = file.split('-');
        const timestamp = parseInt(parts[0], 10);
        list.push({
          filename: file,
          filePath: path.join(config.QUEUE_DIR, file),
          timestamp: isNaN(timestamp) ? Date.now() : timestamp,
          status: file.endsWith('.failed.json') ? 'failed' : 'pending'
        });
        if (list.length >= limit) {
          break; // Hard cap on batch scanning to prevent file descriptor leaks or OOM
        }
      }
    }
  } catch (err) {
    logger.error(`Failed to read queue directory: ${err.message}`);
  } finally {
    if (dir) {
      try { dir.closeSync(); } catch (e) {}
    }
  }
  return list.sort((a, b) => a.timestamp - b.timestamp); // Chronological FIFO sort inside batch
}

/**
 * Locks a packet for active processing.
 */
function transitionToProcessing(packetMeta) {
  const file = packetMeta.filename;
  const oldPath = packetMeta.filePath;
  
  let newName;
  if (file.endsWith('.pending.json')) {
    newName = file.replace('.pending.json', '.processing.json');
  } else if (file.endsWith('.failed.json')) {
    newName = file.replace('.failed.json', '.processing.json');
  } else {
    return null;
  }

  const newPath = path.join(config.QUEUE_DIR, newName);

  try {
    fs.renameSync(oldPath, newPath);
    return {
      filename: newName,
      filePath: newPath
    };
  } catch (err) {
    logger.error(`Failed queue transition to processing for ${file}: ${err.message}`);
    return null;
  }
}

/**
 * Transitions a packet to failed state.
 */
function transitionToFailed(packetMeta) {
  const file = packetMeta.filename;
  const oldPath = packetMeta.filePath;
  const newName = file.replace('.processing.json', '.failed.json');
  const newPath = path.join(config.QUEUE_DIR, newName);

  try {
    fs.renameSync(oldPath, newPath);
    logger.warn(`Packet moved to failed status in offline queue: ${newName}`);
    return true;
  } catch (err) {
    logger.error(`Failed queue transition to failed for ${file}: ${err.message}`);
    return false;
  }
}

/**
 * Completes and removes a packet from the queue.
 */
function completePacket(packetMeta) {
  try {
    fs.unlinkSync(packetMeta.filePath);
    return true;
  } catch (err) {
    logger.error(`Failed to remove completed packet ${packetMeta.filename}: ${err.message}`);
    return false;
  }
}

module.exports = {
  recoverQueue,
  enqueuePacket,
  getQueuedPackets,
  transitionToProcessing,
  transitionToFailed,
  completePacket
};

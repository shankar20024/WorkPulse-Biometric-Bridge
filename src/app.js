const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('./logger');
const queue = require('./queue');
const syncWorker = require('./syncWorker');

// Initialize metrics counters
const metrics = {
  totalProcessedRequests: 0,
  totalQueuedRequests: 0,
  startupTime: new Date().toISOString()
};

// Perform a startup self-test for directory write permissions
function runStartupSelfTest() {
  logger.info('Running diagnostic startup self-test...');
  
  const testDirs = [
    { name: 'Queue Directory', path: config.QUEUE_DIR },
    { name: 'Log Directory', path: config.LOG_DIR }
  ];

  for (const dir of testDirs) {
    const testFile = path.join(dir.path, `.startup-self-test-${Date.now()}.tmp`);
    try {
      // Test write
      fs.writeFileSync(testFile, 'WORKPULSE_SELF_TEST_OK', 'utf8');
      // Test read
      const content = fs.readFileSync(testFile, 'utf8');
      if (content !== 'WORKPULSE_SELF_TEST_OK') {
        throw new Error('Self-test content mismatch.');
      }
      // Test delete
      fs.unlinkSync(testFile);
      logger.info(`Startup Self-Test: Write permission verified for ${dir.name}`);
    } catch (err) {
      logger.error(`CRITICAL_ERROR: Write self-test failed for ${dir.name} at path "${dir.path}": ${err.message}`);
      logger.error('The application cannot start without write permissions to the queue and log folders. Exiting.');
      process.exit(1);
    }
  }
}

// Execute self-test diagnostic
runStartupSelfTest();

// 1. Recover any leftover packets on startup
queue.recoverQueue();

// 2. Start background sync worker daemon
syncWorker.startSyncWorker();

const app = express();
app.use(cors());

// Parse all raw body payloads (required for ZK ADMS tab-separated values)
app.use(express.raw({ type: '*/*', limit: '10mb' }));

// Helper to determine the local shifted GMT Date header expected by ADMS devices
function getHTTPDateHeaderString() {
  const now = new Date();
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  
  const dayName = days[now.getUTCDay()];
  const dateVal = String(now.getUTCDate()).padStart(2, '0');
  const monthName = months[now.getUTCMonth()];
  const yearVal = now.getUTCFullYear();
  const timeVal = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}:${String(now.getUTCSeconds()).padStart(2, '0')}`;
  
  return `${dayName}, ${dateVal} ${monthName} ${yearVal} ${timeVal} GMT`;
}

// 3. Catch-all route to intercept ADMS biometric requests (/iclock/*)
app.all('/iclock*', (req, res) => {
  const deviceSN = req.query.SN || 'UNKNOWN';
  const requestPath = req.path;
  const method = req.method;
  const queryParams = req.query;
  const headers = { ...req.headers };

  // Remove host header to allow correct Axios redirect resolution
  delete headers.host;
  
  // Extract body payload (if present)
  let requestBody = '';
  if (req.body && req.body.length > 0) {
    requestBody = req.body.toString('utf8');
  }

  logger.info(`Received ADMS request ${method} from device ${deviceSN} on path ${requestPath}`);

  metrics.totalProcessedRequests++;

  // Re-map request data structure
  const packetId = `req-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
  const packetData = {
    packetId,
    timestamp: new Date().toISOString(),
    method,
    path: requestPath,
    queryParams,
    headers,
    body: requestBody,
    retryCount: 0
  };

  // Enqueue packet atomically
  const writeSuccessful = queue.enqueuePacket(packetData);
  if (writeSuccessful) {
    metrics.totalQueuedRequests++;
  }

  // Always return HTTP 200 OK immediately with GMT Date headers to release device buffer
  const admsDate = getHTTPDateHeaderString();
  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('Date', admsDate);
  res.status(200).send('OK\n');

  // Trigger sync process in background
  if (writeSuccessful) {
    syncWorker.triggerSync();
  }
});

// 4. Diagnostic & Health Endpoints
// Standard Healthcheck
app.get('/health', (req, res) => {
  res.json({
    status: 'UP',
    timestamp: new Date().toISOString(),
    config: {
      targetCloud: config.CLOUD_URL,
      syncIntervalMs: config.SYNC_INTERVAL_MS
    }
  });
});

// Live Queue Status
app.get('/status', (req, res) => {
  try {
    const queueFiles = queue.getQueuedPackets();
    res.json({
      service: 'workpulse-biometric-bridge',
      status: 'ONLINE',
      systemTime: new Date().toISOString(),
      queueSize: queueFiles.length,
      pendingCount: queueFiles.filter(p => p.status === 'pending').length,
      failedCount: queueFiles.filter(p => p.status === 'failed').length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Production metrics
app.get('/metrics', (req, res) => {
  try {
    const queueFiles = queue.getQueuedPackets();
    res.json({
      startupTime: metrics.startupTime,
      totalProcessedRequests: metrics.totalProcessedRequests,
      totalQueuedRequests: metrics.totalQueuedRequests,
      activeQueueSize: queueFiles.length,
      memoryUsage: process.memoryUsage()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Simple root diagnostic response
app.get('/', (req, res) => {
  res.redirect('/status');
});

// Start Express Server
const server = app.listen(config.PORT, '0.0.0.0', () => {
  logger.info(`=======================================================`);
  logger.info(`WorkPulse Biometric Bridge daemon initialized successfully`);
  logger.info(`Listening on http://0.0.0.0:${config.PORT}`);
  logger.info(`Sync target: ${config.CLOUD_URL}`);
  logger.info(`=======================================================`);
});

// 5. Graceful Shutdown hook registration
function handleGracefulShutdown(signal) {
  logger.info(`Shutdown signal ${signal} received. Initiating graceful shutdown...`);
  
  // Close HTTP server first
  server.close(() => {
    logger.info('HTTP server closed successfully.');
    logger.info('WorkPulse Biometric Bridge stopped cleanly. Goodbye.');
    process.exit(0);
  });

  // Force exit after 10s if connections hang
  setTimeout(() => {
    logger.warn('Forced shutdown timeout reached. Terminating process.');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));

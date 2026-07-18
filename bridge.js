const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const cors = require('cors');

// Configuration
const CLOUD_URL = 'https://workpulse-dszi.vercel.app'; // Target Vercel production deployment
const PORT = process.env.PORT || 80; // Standard HTTP port for ADMS device traffic
const QUEUE_DIR = path.join(__dirname, 'queue');
const LOG_FILE = path.join(__dirname, 'bridge.log');

// Ensure queue directory exists
if (!fs.existsSync(QUEUE_DIR)) {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
}

// Logging Helper
function log(message, level = 'INFO') {
  const timestamp = new Date().toISOString();
  const logLine = `[${timestamp}] [${level}] ${message}\n`;
  console.log(logLine.trim());
  try {
    fs.appendFileSync(LOG_FILE, logLine, 'utf8');
  } catch (err) {
    console.error('Failed to write to log file:', err.message);
  }
}

const app = express();
app.use(cors());

// Parse raw body for biometric terminal payloads
app.use(express.raw({ type: '*/*', limit: '10mb' }));

// Helper to determine the local shifted GMT Date header expected by ADMS devices
function getHTTPDateHeaderString() {
  const now = new Date();
  // ZK ADMS firmware parses the Date header to sync machine clocks
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  
  const dayName = days[now.getUTCDay()];
  const dateVal = String(now.getUTCDate()).padStart(2, '0');
  const monthName = months[now.getUTCMonth()];
  const yearVal = now.getUTCFullYear();
  const timeVal = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}:${String(now.getUTCSeconds()).padStart(2, '0')}`;
  
  return `${dayName}, ${dateVal} ${monthName} ${yearVal} ${timeVal} GMT`;
}

// Catch-all route to intercept ADMS biometric requests (/iclock/*)
app.all('/iclock*', async (req, res) => {
  const deviceSN = req.query.SN || 'UNKNOWN';
  const requestPath = req.path;
  const method = req.method;
  const queryParams = req.query;
  const headers = { ...req.headers };

  // Remove host header to allow correct Axios resolution
  delete headers.host;
  
  // Extract body payload (if present)
  let requestBody = '';
  if (req.body && req.body.length > 0) {
    requestBody = req.body.toString('utf8');
  }

  log(`Received ${method} from device ${deviceSN} on ${requestPath}`);

  // Create a unique identifier for this request packet
  const packetId = `req-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
  const packetFile = path.join(QUEUE_DIR, `${packetId}.json`);

  // Write payload to offline file queue first (FIFO buffer step)
  const packetData = {
    packetId,
    timestamp: new Date().toISOString(),
    method,
    path: requestPath,
    queryParams,
    headers,
    body: requestBody
  };

  try {
    fs.writeFileSync(packetFile, JSON.stringify(packetData, null, 2), 'utf8');
  } catch (err) {
    log(`Failed to buffer request packet to disk: ${err.message}`, 'ERROR');
  }

  // Always return HTTP 200 OK immediately to the device so it releases its buffer
  const admsDate = getHTTPDateHeaderString();
  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('Date', admsDate);
  res.status(200).send('OK\n');

  // Trigger background forwarder synchronously to attempt instant sync
  triggerForwarder();
});

// Background Sync Queue Worker
let isProcessing = false;
let backoffActive = false;
let backoffTimer = 0;

async function triggerForwarder() {
  if (isProcessing) return;
  if (backoffActive) {
    // Skip if in network backoff cooldown
    if (Date.now() < backoffTimer) return;
    backoffActive = false;
  }

  isProcessing = true;

  try {
    // Read all files in the queue folder
    let files = fs.readdirSync(QUEUE_DIR);
    // Sort files by timestamp suffix (JSON filenames start with req-timestamp)
    files = files
      .filter(f => f.startsWith('req-') && f.endsWith('.json'))
      .sort((a, b) => a.localeCompare(b)); // Simple string sorting guarantees chronologically correct sorting

    if (files.length > 0) {
      log(`Queue processing active: ${files.length} packets pending sync.`);
    }

    for (const file of files) {
      const filePath = path.join(QUEUE_DIR, file);
      
      // Read and parse queued packet
      let packet;
      try {
        const rawContent = fs.readFileSync(filePath, 'utf8');
        packet = JSON.parse(rawContent);
      } catch (err) {
        log(`Failed to parse file ${file}: ${err.message}. Removing corrupted record.`, 'WARN');
        try { fs.unlinkSync(filePath); } catch (e) {}
        continue;
      }

      // Rebuild target URL
      const targetUrl = new URL(packet.path, CLOUD_URL);
      Object.keys(packet.queryParams).forEach(key => {
        targetUrl.searchParams.append(key, packet.queryParams[key]);
      });

      log(`Forwarding packet ${packet.packetId} to ${targetUrl.toString()}...`);

      try {
        const response = await axios({
          method: packet.method,
          url: targetUrl.toString(),
          headers: packet.headers,
          data: packet.body,
          timeout: 10000 // 10s execution timeout
        });

        if (response.status === 200) {
          log(`Successfully synced packet ${packet.packetId} to cloud.`);
          // Delete file from offline queue on successful upload
          try {
            fs.unlinkSync(filePath);
          } catch (e) {
            log(`Could not delete file ${file}: ${e.message}`, 'WARN');
          }
        } else {
          throw new Error(`Cloud returned status ${response.status}`);
        }
      } catch (err) {
        log(`Failed to forward packet ${packet.packetId}. Reason: ${err.message}`, 'ERROR');
        // Stop batch processing immediately to preserve FIFO sequence order
        // Trigger 15-second backoff cooldown before retrying to save CPU/bandwidth
        backoffActive = true;
        backoffTimer = Date.now() + 15000;
        log(`Worker entering network backoff cooldown for 15 seconds.`, 'INFO');
        break;
      }
    }
  } catch (err) {
    log(`Error in queue forwarder tick: ${err.message}`, 'ERROR');
  } finally {
    isProcessing = false;
  }
}

// Scheduled Cron Poller (Every 5 seconds)
setInterval(triggerForwarder, 5000);

// Default endpoint
app.get('/', (req, res) => {
  res.json({
    status: 'ONLINE',
    service: 'WorkPulse Biometric Bridge',
    target: CLOUD_URL,
    queuedPackets: fs.readdirSync(QUEUE_DIR).filter(f => f.endsWith('.json')).length
  });
});

app.listen(PORT, '0.0.0.0', () => {
  log(`WorkPulse Biometric Bridge running on http://0.0.0.0:${PORT}`);
  log(`Sync target set to: ${CLOUD_URL}`);
});

const path = require('path');
const dotenv = require('dotenv');

// Load environment variables from .env file inside bridge root
dotenv.config({ path: path.join(__dirname, '../.env') });

const config = {
  PORT: parseInt(process.env.PORT || '80', 10),
  CLOUD_URL: process.env.CLOUD_URL || 'https://workpulse-dszi.vercel.app',
  LOG_DIR: process.env.LOG_DIR || path.join(__dirname, '../logs'),
  QUEUE_DIR: process.env.QUEUE_DIR || path.join(__dirname, '../queue'),
  SYNC_INTERVAL_MS: parseInt(process.env.SYNC_INTERVAL_MS || '5000', 10),
  AXIOS_TIMEOUT_MS: parseInt(process.env.AXIOS_TIMEOUT_MS || '10000', 10),
  RETRY_LIMIT: parseInt(process.env.RETRY_LIMIT || '5', 10),
  BACKOFF_TIME_MS: parseInt(process.env.BACKOFF_TIME_MS || '15000', 10)
};

// Configuration validation on startup
function validateConfig() {
  if (isNaN(config.PORT) || config.PORT <= 0 || config.PORT > 65535) {
    throw new Error(`Configuration Error: Invalid port number "${process.env.PORT}"`);
  }

  try {
    new URL(config.CLOUD_URL);
  } catch (err) {
    throw new Error(`Configuration Error: Invalid CLOUD_URL "${config.CLOUD_URL}". Must be a valid URL string.`);
  }

  if (isNaN(config.SYNC_INTERVAL_MS) || config.SYNC_INTERVAL_MS < 1000) {
    throw new Error(`Configuration Error: SYNC_INTERVAL_MS must be at least 1000ms.`);
  }

  if (isNaN(config.AXIOS_TIMEOUT_MS) || config.AXIOS_TIMEOUT_MS < 1000) {
    throw new Error(`Configuration Error: AXIOS_TIMEOUT_MS must be at least 1000ms.`);
  }

  if (isNaN(config.RETRY_LIMIT) || config.RETRY_LIMIT < 0) {
    throw new Error(`Configuration Error: RETRY_LIMIT must be a non-negative integer.`);
  }

  if (isNaN(config.BACKOFF_TIME_MS) || config.BACKOFF_TIME_MS < 1000) {
    throw new Error(`Configuration Error: BACKOFF_TIME_MS must be at least 1000ms.`);
  }
}

validateConfig();

module.exports = config;

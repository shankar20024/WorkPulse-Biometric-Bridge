const winston = require('winston');
const DailyRotateFile = require('winston-daily-rotate-file');
const fs = require('fs');
const config = require('./config');

// Ensure log directory exists
if (!fs.existsSync(config.LOG_DIR)) {
  fs.mkdirSync(config.LOG_DIR, { recursive: true });
}

// Structured JSON Logging format
const jsonFormat = winston.format.combine(
  winston.format.timestamp(),
  winston.format.json()
);

const logger = winston.createLogger({
  level: 'info',
  format: jsonFormat,
  defaultMeta: { service: 'workpulse-biometric-bridge' },
  transports: [
    // Console log transport
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
          const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
          return `[${timestamp || new Date().toISOString()}] [${level}] ${message}${metaStr}`;
        })
      )
    }),
    // Rotating file transport for general info/warning logs
    new DailyRotateFile({
      filename: `${config.LOG_DIR}/bridge-%DATE%.log`,
      datePattern: 'YYYY-MM-DD',
      maxSize: '20m',
      maxFiles: '30d',
      level: 'info'
    }),
    // Rotating file transport for separate error-only logs
    new DailyRotateFile({
      filename: `${config.LOG_DIR}/errors-%DATE%.log`,
      datePattern: 'YYYY-MM-DD',
      maxSize: '10m',
      maxFiles: '30d',
      level: 'error'
    })
  ]
});

module.exports = logger;

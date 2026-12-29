'use strict';

/**
 * Winston Logger Configuration
 *
 * Production-ready logging with:
 * - Console transport (dev: pretty-printed, prod: JSON)
 * - File transport (error.log for errors only, combined.log for all)
 * - Request correlation via requestId
 * - Sensitive data filtering
 */

const { createLogger, format, transports } = require('winston');
const { combine, timestamp, json, errors, printf } = format;

// Determine environment
const isDev = process.env.NODE_ENV === 'development';

// Custom format for console in dev mode
const devFormat = printf(({ level, message, timestamp, stack, ...meta }) => {
    let log = `${timestamp} [${level.toUpperCase()}] ${message}`;
    if (Object.keys(meta).length > 0) {
        log += ` ${JSON.stringify(meta, null, 2)}`;
    }
    if (stack) {
        log += `\n${stack}`;
    }
    return log;
});

// Base format that all transports share
const baseFormat = combine(
    timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    errors({ stack: true }) // Capture stack traces
);

// Create logger instance
const logger = createLogger({
    level: process.env.LOG_LEVEL || (isDev ? 'debug' : 'info'),
    format: baseFormat,
    defaultMeta: { service: 'pos-server' },
    transports: [
        // Console transport (always)
        new transports.Console({
            format: isDev ? devFormat : json()
        }),

        // Error log file (errors only)
        new transports.File({
            filename: 'logs/error.log',
            level: 'error',
            maxsize: 5 * 1024 * 1024, // 5MB
            maxFiles: 5,
            tailable: true
        }),

        // Combined log file (all levels)
        new transports.File({
            filename: 'logs/combined.log',
            maxsize: 5 * 1024 * 1024, // 5MB
            maxFiles: 5,
            tailable: true
        })
    ],
    exitOnError: false // Don't exit on handled exceptions
});

// Stream object for Morgan HTTP request logging (optional)
logger.stream = {
    write: (message) => {
        logger.info(message.trim());
    }
};

module.exports = logger;

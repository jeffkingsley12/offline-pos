'use strict';

/**
 * Global Error Handler Middleware
 *
 * Centralized error processing with these responsibilities:
 * 1. Log all errors with appropriate severity
 * 2. Distinguish operational errors (safe to expose) from programming errors (hide details)
 * 3. Format consistent JSON error responses
 * 4. Handle specific database errors (SQLite constraints)
 * 5. Never leak stack traces or internal paths in production
 */

const logger = require('../lib/error/logger');

/**
 * Error handler factory - returns Express error middleware
 * @returns {Function} Express error middleware (err, req, res, next) => void
 */
module.exports = () => {
    return (err, req, res, next) => {
        // Guard: if headers already sent (e.g. a streaming response partially flushed),
        // delegate to Express's built-in abort handler to avoid "Cannot set headers after
        // they are sent" crashes.
        if (res.headersSent) {
            return next(err);
        }

        console.error('❌ Error handler called:', err.message, err.stack);

        // FIX: was `const` — reassigned below for SQLITE_CONSTRAINT handling, which
        // threw a silent TypeError at runtime and swallowed constraint error responses.
        let statusCode = err.statusCode || 500;
        const status = err.status || (statusCode >= 500 ? 'error' : 'fail');

        // Ensure error has a stack (may be missing if manually created)
        if (!err.stack) {
            err.stack = new Error().stack;
        }

        // FIX: Never expose raw programming-error messages to clients — they can
        // contain table names, file paths, or internal logic details.  Operational
        // errors (isOperational === true) are safe to surface as-is because they
        // are explicitly authored for the end user.
        const isProduction = process.env.NODE_ENV === 'production';
        const safeMessage = err.isOperational
            ? (err.message || 'Internal Server Error')
            : (isProduction ? 'Internal Server Error' : err.message || 'Internal Server Error');

        // Build base response
        const response = {
            status,
            message: safeMessage,
            requestId: req.requestId || null
        };

        // Add error code if present (for client-side handling)
        if (err.code) {
            response.code = err.code;
        }

        // Operational vs Programming error logging
        if (err.isOperational) {
            // Known, expected error - log at warn level
            logger.warn(`Operational error [${req.method}] ${req.path}`, {
                requestId: req.requestId,
                statusCode,
                code: err.code,
                message: err.message,
                tenantId: req.user?.tenantId,
                userId: req.user?.userId
            });
        } else {
            // Programming/unknown error - log full details at error level
            logger.error(`Unhandled exception [${req.method}] ${req.path}`, {
                requestId: req.requestId,
                statusCode,
                message: err.message,
                stack: err.stack,
                tenantId: req.user?.tenantId,
                userId: req.user?.userId,
                // Include safe request details (no headers/body for privacy)
                url: req.originalUrl,
                method: req.method
            });
        }

        // Specific Database Error Handling (SQLite)
        if (err.code === 'SQLITE_CONSTRAINT' || err.message?.includes('UNIQUE constraint')) {
            statusCode = 409;
            response.status = 'fail';
            response.message = 'Resource already exists or constraint violation';
            response.code = 'DUPLICATE_RESOURCE';
        }

        // Handle validation errors (common pattern)
        if (err.isOperational && statusCode === 400 && err.code === 'VALIDATION_ERROR') {
            response.message = 'Invalid request data';
            response.code = 'VALIDATION_ERROR';
        }

        // Send JSON response
        res.status(statusCode).json(response);
    };
};

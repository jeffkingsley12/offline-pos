'use strict';

/**
 * Custom application error class
 *
 * Extends the native Error to provide:
 * - statusCode: HTTP status code (400, 404, 500, etc.)
 * - status: 'fail' for 4xx, 'error' for 5xx
 * - isOperational: true for expected errors, false for bugs
 *
 * Operational errors are safe to expose to clients.
 * Programming errors should be logged but not leak details.
 */
class AppError extends Error {
    /**
     * @param {string} message - Human-readable error message
     * @param {number} statusCode - HTTP status code
     * @param {string} [code] - Optional error code for client handling
     * @param {boolean} [isOperational] - Whether this is an expected error (default: true)
     */
    constructor(message, statusCode, code = 'INTERNAL_ERROR', isOperational = true) {
        super(message);

        this.statusCode = statusCode;
        this.status = `${statusCode}`.startsWith('4') ? 'fail' : 'error';
        this.code = code;
        this.isOperational = isOperational;

        // Capture stack trace excluding this constructor
        Error.captureStackTrace(this, this.constructor);
    }
}

module.exports = AppError;

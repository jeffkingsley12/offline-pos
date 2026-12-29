'use strict';

/**
 * Async Handler Wrapper
 *
 * Eliminates repetitive try/catch blocks in Express route handlers.
 * Wraps async route functions and automatically forwards rejected promises
 * to Express error-handling middleware.
 *
 * Usage:
 *   router.post('/', asyncHandler(async (req, res, next) => {
 *     const data = await someAsyncOperation();
 *     res.json(data);
 *   }));
 *
 * @param {Function} fn - Async route handler function (req, res, next) => Promise
 * @returns {Function} Express middleware with error catching
 */
module.exports = (fn) => {
    return (req, res, next) => {
        fn(req, res, next).catch(next);
    };
};

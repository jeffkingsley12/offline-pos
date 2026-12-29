/**
 * Centralized server configuration and environment variables.
 * Ensures consistent secrets and settings across all service modules.
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config(); // Fallback to current working directory .env if any

const JWT_SECRET = process.env.JWT_SECRET;
const IS_DEVELOPMENT = process.env.NODE_ENV === 'development';

if (!JWT_SECRET) {
    if (!IS_DEVELOPMENT) {
        // Strictly fail in production, staging, testing, or undefined states
        throw new Error('CRITICAL: JWT_SECRET environment variable is strictly required outside of development.');
    } else {
        console.warn('⚠️ WARNING: JWT_SECRET not found. Using unsafe development fallback.');
    }
}

module.exports = {
    JWT_SECRET: JWT_SECRET || 'dev-unsafe-fallback-secret-key',
    BCRYPT_SALT_ROUNDS: 10,
    IS_PRODUCTION: process.env.NODE_ENV === 'production'
};

const axios = require('axios');
const crypto = require('crypto');
const { nanoid } = require('nanoid');
const { getMasterDb } = require('../lib/masterDb');

/**
 * Payment Service for MTN and Airtel Mobile Money
 * Handles payment initiation, verification, and webhook processing
 */

class PaymentService {
  constructor() {
    this.mtnConfig = {
      apiKey: process.env.MTN_API_KEY,
      apiSecret: process.env.MTN_API_SECRET,
      baseUrl: process.env.MTN_BASE_URL || 'https://sandbox.momo.mtn.com',
      callbackUrl: process.env.MTN_CALLBACK_URL || 'http://localhost:3001/billing/webhook/mtn'
    };

    this.airtelConfig = {
      apiKey: process.env.AIRTEL_API_KEY,
      apiSecret: process.env.AIRTEL_API_SECRET,
      baseUrl: process.env.AIRTEL_BASE_URL || 'https://openapi.airtel.africa',
      callbackUrl: process.env.AIRTEL_CALLBACK_URL || 'http://localhost:3001/billing/webhook/airtel'
    };

    // Token cache with expiry tracking
    this.mtnToken = { accessToken: null, expiresAt: 0 };
    this.airtelToken = { accessToken: null, expiresAt: 0 };
    
    // Standard timeout for provider API calls (ms)
    this.API_TIMEOUT = 10000;
  }

  /**
   * Get cached MTN token or request new one
   * Tokens typically valid for 1 hour, we refresh after 50 mins (3000s)
   */
  async getMtnToken() {
    const now = Date.now();
    const TOKEN_REFRESH_BUFFER = 50 * 60 * 1000; // 50 minutes in ms

    if (this.mtnToken.accessToken && (now - this.mtnToken.expiresAt) < TOKEN_REFRESH_BUFFER) {
      return this.mtnToken.accessToken;
    }

    try {
      const response = await axios.post(
        `${this.mtnConfig.baseUrl}/collection/token/`,
        {},
        {
          headers: {
            'Ocp-Apim-Subscription-Key': this.mtnConfig.apiKey,
            Authorization: `Basic ${Buffer.from(`${this.mtnConfig.apiKey}:${this.mtnConfig.apiSecret}`).toString('base64')}`
          },
          timeout: this.API_TIMEOUT
        }
      );

      this.mtnToken = {
        accessToken: response.data.access_token,
        expiresAt: now
      };

      return this.mtnToken.accessToken;
    } catch (error) {
      console.error('MTN Token Error:', error.response?.data || error.message);
      throw new Error('Failed to obtain MTN access token');
    }
  }

  /**
   * Get cached Airtel token or request new one
   */
  async getAirtelToken() {
    const now = Date.now();
    const TOKEN_REFRESH_BUFFER = 50 * 60 * 1000; // 50 minutes

    if (this.airtelToken.accessToken && (now - this.airtelToken.expiresAt) < TOKEN_REFRESH_BUFFER) {
      return this.airtelToken.accessToken;
    }

    try {
      const response = await axios.post(
        `${this.airtelConfig.baseUrl}/auth/oauth2/token`,
        {
          client_id: this.airtelConfig.apiKey,
          client_secret: this.airtelConfig.apiSecret,
          grant_type: 'client_credentials'
        },
        { timeout: this.API_TIMEOUT }
      );

      this.airtelToken = {
        accessToken: response.data.access_token,
        expiresAt: now
      };

      return this.airtelToken.accessToken;
    } catch (error) {
      console.error('Airtel Token Error:', error.response?.data || error.message);
      throw new Error('Failed to obtain Airtel access token');
    }
  }

  /**
   * Initiate MTN Mobile Money payment
   */
  async initiateMtnPayment(tenantId, amount, phoneNumber, referenceId) {
    try {
      const accessToken = await this.getMtnToken();

      const paymentResponse = await axios.post(
        `${this.mtnConfig.baseUrl}/collection/v1_0/requesttopay`,
        {
          amount: amount.toString(),
          currency: 'UGX',
          externalId: referenceId,
          payer: {
            partyIdType: 'MSISDN',
            partyId: phoneNumber
          },
          payerMessage: 'POS Subscription Payment',
          payeeNote: 'Payment for POS subscription'
        },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'X-Target-Environment': process.env.MTN_ENVIRONMENT || 'sandbox',
            'Ocp-Apim-Subscription-Key': this.mtnConfig.apiKey
          },
          timeout: this.API_TIMEOUT
        }
      );

      return {
        success: true,
        transactionId: paymentResponse.data.transactionId,
        status: 'pending',
        provider: 'mtn_mobile_money'
      };
    } catch (error) {
      console.error('MTN Payment Initiation Error:', error.response?.data || error.message);
      return {
        success: false,
        error: error.response?.data?.message || 'Failed to initiate MTN payment',
        provider: 'mtn_mobile_money'
      };
    }
  }

  /**
   * Initiate Airtel Money payment
   */
  async initiateAirtelPayment(tenantId, amount, phoneNumber, referenceId) {
    try {
       const accessToken = await this.getAirtelToken();

      // Initiate payment
      const paymentResponse = await axios.post(
        `${this.airtelConfig.baseUrl}/api/v1/checkout/uganda/pay`,
        {
          amount: amount,
          currency: 'UGX',
          country: 'UG',
          identifier: referenceId,
          returnUrl: `${this.airtelConfig.callbackUrl}/success`,
          cancelUrl: `${this.airtelConfig.callbackUrl}/cancel`,
          phoneNumber: phoneNumber,
          paymentProviders: [{ provider: 'MONEY', value: phoneNumber }],
          expiryDate: new Date(Date.now() + 15 * 60 * 1000).toISOString() // 15 minutes
        },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          },
          timeout: this.API_TIMEOUT
        }
      );

      return {
        success: true,
        transactionId: paymentResponse.data.transactionId,
        status: 'pending',
        provider: 'airtel_money',
        checkoutUrl: paymentResponse.data.checkoutUrl
      };
    } catch (error) {
      console.error('Airtel Payment Initiation Error:', error.response?.data || error.message);
      return {
        success: false,
        error: error.response?.data?.message || 'Failed to initiate Airtel payment',
        provider: 'airtel_money'
      };
    }
  }

  /**
   * Verify MTN payment status with server-to-server check
   * CRITICAL: Validates webhook data against provider's official state
   */
  async verifyMtnPayment(referenceId) {
    try {
      const accessToken = await this.getMtnToken();

      const statusResponse = await axios.get(
        `${this.mtnConfig.baseUrl}/collection/v1_0/requesttopay/${referenceId}`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'X-Target-Environment': process.env.MTN_ENVIRONMENT || 'sandbox',
            'Ocp-Apim-Subscription-Key': this.mtnConfig.apiKey
          },
          timeout: this.API_TIMEOUT
        }
      );

      const { status, externalId, amount, currency } = statusResponse.data;

      return {
        success: status?.toUpperCase() === 'SUCCESSFUL',
        status: status?.toLowerCase() || 'unknown', // successful, failed, or pending
        externalId,
        amount,
        currency,
        provider: 'mtn_mobile_money',
        referenceId
      };
    } catch (error) {
      if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
        console.error('MTN Verification Timeout:', referenceId);
        return { success: false, status: 'error', error: 'TIMEOUT', provider: 'mtn_mobile_money' };
      }
      if (error.response?.status === 429) {
        console.error('MTN API Rate Limit:', referenceId);
        return { success: false, status: 'error', error: 'RATE_LIMIT', provider: 'mtn_mobile_money' };
      }
      console.error('MTN Verification Error:', error.response?.data || error.message);
      return { success: false, status: 'error', error: 'PROVIDER_UNREACHABLE', provider: 'mtn_mobile_money' };
    }
  }

  /**
   * Verify Airtel payment status with server-to-server check
   * CRITICAL: Validates webhook data against provider's official state
   */
  async verifyAirtelPayment(transactionId) {
    try {
      const accessToken = await this.getAirtelToken();

      const response = await axios.get(
        `${this.airtelConfig.baseUrl}/standard/v1/payments/${transactionId}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'X-Country': 'UG',
            'X-Currency': 'UGX',
            Authorization: `Bearer ${accessToken}`
          },
          timeout: this.API_TIMEOUT
        }
      );

      // Airtel returns status within a nested data object
      const paymentData = response.data?.data?.transaction;

      return {
        success: paymentData?.status === 'TS', // 'TS' = Transaction Successful
        status: paymentData?.status, // 'TS', 'TF', 'TP' etc.
        amount: paymentData?.amount,
        reference: paymentData?.id,
        provider: 'airtel_money'
      };
    } catch (error) {
      if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
        console.error('Airtel Verification Timeout:', transactionId);
        return { success: false, status: 'error', error: 'TIMEOUT', provider: 'airtel_money' };
      }
      if (error.response?.status === 429) {
        console.error('Airtel API Rate Limit:', transactionId);
        return { success: false, status: 'error', error: 'RATE_LIMIT', provider: 'airtel_money' };
      }
      console.error('Airtel Verification Error:', error.response?.data || error.message);
      return { success: false, status: 'error', error: 'VERIFICATION_FAILED', provider: 'airtel_money' };
    }
  }

  /**
   * Store payment record in database
   */
  async storePaymentRecord(paymentData) {
    const masterDb = getMasterDb();
    
    try {
      const paymentId = paymentData.paymentId || nanoid();
      
      masterDb.prepare(`
        INSERT INTO payments (
          id, tenant_id, subscription_id, amount, currency, status, 
          provider, provider_reference, metadata, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        paymentId,
        paymentData.tenantId,
        paymentData.subscriptionId,
        paymentData.amount,
        paymentData.currency || 'UGX',
        paymentData.status,
        paymentData.provider,
        paymentData.providerReference || paymentData.transactionId,
        JSON.stringify(paymentData.metadata || {}),
        new Date().toISOString()
      );

      return paymentId;
    } catch (error) {
      console.error('Failed to store payment record:', error);
      throw error;
    }
  }

  /**
   * Update payment status in database
   */
  async updatePaymentStatus(paymentId, status, completedAt = null) {
    const masterDb = getMasterDb();
    
    try {
      masterDb.prepare(`
        UPDATE payments 
        SET status = ?, completed_at = ?
        WHERE id = ?
      `).run(
        status,
        completedAt || new Date().toISOString(),
        paymentId
      );
    } catch (error) {
      console.error('Failed to update payment status:', error);
      throw error;
    }
  }

  /**
   * Verify MTN webhook signature
   * Validates using HMAC-SHA256 with MTN_SIGNATURE_SECRET
   */
  verifyMtnWebhook(req) {
    const secret = process.env.MTN_SIGNATURE_SECRET;
    if (!secret) {
      if (process.env.NODE_ENV === 'development') {
        console.warn('⚠️ MTN_SIGNATURE_SECRET not set, allowing in development');
        return true;
      }
      console.error('❌ MTN webhook: MTN_SIGNATURE_SECRET is not configured');
      return false;
    }
    const signature = req.headers['x-mtn-signature'];
    if (!signature) {
      console.error('❌ MTN webhook: missing x-mtn-signature header');
      return false;
    }
    try {
      const payload = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      const computed = crypto.createHmac('sha256', secret).update(payload).digest('hex');
      const expected = signature.toLowerCase().trim();
      const computedBuf = Buffer.from(computed);
      const expectedBuf = Buffer.from(expected);
      if (computedBuf.length !== expectedBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(computedBuf, expectedBuf);
    } catch (err) {
      console.error('❌ MTN webhook signature verification error:', err.message);
      return false;
    }
  }

  /**
   * Verify Airtel webhook signature
   * Validates using HMAC-SHA256 with AIRTEL_SIGNATURE_SECRET
   */
  verifyAirtelWebhook(req) {
    const secret = process.env.AIRTEL_SIGNATURE_SECRET;
    if (!secret) {
      if (process.env.NODE_ENV === 'development') {
        console.warn('⚠️ AIRTEL_SIGNATURE_SECRET not set, allowing in development');
        return true;
      }
      console.error('❌ Airtel webhook: AIRTEL_SIGNATURE_SECRET is not configured');
      return false;
    }
    const signature = req.headers['x-airtel-signature'] || req.headers['x-signature'];
    if (!signature) {
      console.error('❌ Airtel webhook: missing signature header');
      return false;
    }
    try {
      const payload = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      const computed = crypto.createHmac('sha256', secret).update(payload).digest('hex');
      const expected = signature.toLowerCase().trim();
      const computedBuf = Buffer.from(computed);
      const expectedBuf = Buffer.from(expected);
      if (computedBuf.length !== expectedBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(computedBuf, expectedBuf);
    } catch (err) {
      console.error('❌ Airtel webhook signature verification error:', err.message);
      return false;
    }
  }
}

module.exports = new PaymentService();
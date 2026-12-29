const { getMasterDb } = require('../lib/masterDb');

/**
 * Notification Service for billing events
 * Handles email and SMS notifications for trial expiry, payment due, etc.
 */

class NotificationService {
   constructor() {
     // In production, these would be initialized with actual service clients
     this.emailService = null; // SendGrid, AWS SES, etc.
     this.smsService = null;   // Twilio, Africa's Talking, etc.
     this.baseUrl = process.env.APP_BASE_URL || 'http://localhost:3000';
   }

  /**
   * Send trial expiry warning notification
   */
  async sendTrialExpiryWarning(tenantId, daysLeft) {
    try {
      const masterDb = getMasterDb();
      const tenant = masterDb.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId);
      const owner = masterDb.prepare(`
        SELECT u.email, u.phone 
        FROM users u 
        WHERE u.tenant_id = ? AND u.role = 'owner' 
        LIMIT 1
      `).get(tenantId);

      if (!owner) return false;

      const tenantName = tenant?.name || tenantId;
      const subject = `Your POS trial ends in ${daysLeft} day${daysLeft !== 1 ? 's' : ''}`;
      const message = `
        Hello,
        
        Your trial for ${tenantName} POS system will expire in ${daysLeft} day${daysLeft !== 1 ? 's' : ''}.
        
        To avoid service interruption, please upgrade your subscription before the trial ends.
        
         You can upgrade at: ${this.baseUrl}/billing/upgrade
        
        Thank you for using our POS system!
      `;

      // Send email
      if (owner.email) {
        await this.sendEmail(owner.email, subject, message);
      }

      // Send SMS
      if (owner.phone) {
        await this.sendSMS(owner.phone, `${subject}: ${message}`);
      }

      return true;
    } catch (error) {
      console.error('Failed to send trial expiry warning:', error);
      return false;
    }
  }

  /**
   * Send payment due notification
   */
  async sendPaymentDueNotification(tenantId, amount, dueDate) {
    try {
      const masterDb = getMasterDb();
      const tenant = masterDb.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId);
      const owner = masterDb.prepare(`
        SELECT u.email, u.phone 
        FROM users u 
        WHERE u.tenant_id = ? AND u.role = 'owner' 
        LIMIT 1
      `).get(tenantId);

      if (!owner) return false;

      const tenantName = tenant?.name || tenantId;
      const formattedDate = new Date(dueDate).toLocaleDateString();
      const subject = `Payment of ${amount} UGX due on ${formattedDate}`;
      const message = `
        Hello,
        
        A payment of ${amount} UGX is due for ${tenantName} POS system on ${formattedDate}.
        
        Please make payment to avoid service suspension.
        
         You can pay at: ${this.baseUrl}/billing/payment-method
        
        Thank you for using our POS system!
      `;

      // Send email
      if (owner.email) {
        await this.sendEmail(owner.email, subject, message);
      }

      // Send SMS
      if (owner.phone) {
        await this.sendSMS(owner.phone, `${subject}: Please pay ${amount} UGX by ${formattedDate} to avoid suspension.`);
      }

      return true;
    } catch (error) {
      console.error('Failed to send payment due notification:', error);
      return false;
    }
  }

  /**
   * Send subscription activated notification
   */
  async sendSubscriptionActivatedNotification(tenantId, plan) {
    try {
      const masterDb = getMasterDb();
      const tenant = masterDb.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId);
      const owner = masterDb.prepare(`
        SELECT u.email, u.phone 
        FROM users u 
        WHERE u.tenant_id = ? AND u.role = 'owner' 
        LIMIT 1
      `).get(tenantId);

      if (!owner) return false;

      const tenantName = tenant?.name || tenantId;
      const subject = `Your ${plan} plan is now active`;
      const message = `
        Hello,
        
        Your ${plan} plan for ${tenantName} POS system is now active.
        
        You have access to all features included in your plan.
        
        Thank you for upgrading!
      `;

      // Send email
      if (owner.email) {
        await this.sendEmail(owner.email, subject, message);
      }

      // Send SMS
      if (owner.phone) {
        await this.sendSMS(owner.phone, `Your ${plan} plan is now active. Enjoy your POS system!`);
      }

      return true;
    } catch (error) {
      console.error('Failed to send subscription activated notification:', error);
      return false;
    }
  }

  /**
   * Send subscription canceled notification
   */
  async sendSubscriptionCanceledNotification(tenantId, accessUntil) {
    try {
      const masterDb = getMasterDb();
      const tenant = masterDb.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId);
      const owner = masterDb.prepare(`
        SELECT u.email, u.phone 
        FROM users u 
        WHERE u.tenant_id = ? AND u.role = 'owner' 
        LIMIT 1
      `).get(tenantId);

      if (!owner) return false;

      const tenantName = tenant?.name || tenantId;
      const formattedDate = new Date(accessUntil).toLocaleDateString();
      const subject = `Your subscription has been canceled`;
      const message = `
        Hello,
        
        Your subscription for ${tenantName} POS system has been canceled.
        
        You will have access to the system until ${formattedDate}.
        
         To restore service, please resubscribe at: ${this.baseUrl}/billing/upgrade
        
        Thank you for using our POS system!
      `;

      // Send email
      if (owner.email) {
        await this.sendEmail(owner.email, subject, message);
      }

      // Send SMS
      if (owner.phone) {
        await this.sendSMS(owner.phone, `Subscription canceled. Access until ${formattedDate}. Resubscribe to restore service.`);
      }

      return true;
    } catch (error) {
      console.error('Failed to send subscription canceled notification:', error);
      return false;
    }
  }

  /**
   * Send payment success notification
   */
  async sendPaymentSuccessNotification(tenantId, amount, transactionId) {
    try {
      const masterDb = getMasterDb();
      const tenant = masterDb.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId);
      const owner = masterDb.prepare(`
        SELECT u.email, u.phone 
        FROM users u 
        WHERE u.tenant_id = ? AND u.role = 'owner' 
        LIMIT 1
      `).get(tenantId);

      if (!owner) return false;

      const tenantName = tenant?.name || tenantId;
      const subject = `Payment of ${amount} UGX successful`;
      const message = `
        Hello,
        
        Your payment of ${amount} UGX for ${tenantName} POS system was successful.
        
        Transaction ID: ${transactionId}
        
        Thank you for your payment!
      `;

      // Send email
      if (owner.email) {
        await this.sendEmail(owner.email, subject, message);
      }

      // Send SMS
      if (owner.phone) {
        await this.sendSMS(owner.phone, `Payment of ${amount} UGX successful. TXID: ${transactionId}`);
      }

      return true;
    } catch (error) {
      console.error('Failed to send payment success notification:', error);
      return false;
    }
  }

  /**
   * Send payment failed notification
   */
  async sendPaymentFailedNotification(tenantId, amount, reason) {
    try {
      const masterDb = getMasterDb();
      const tenant = masterDb.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId);
      const owner = masterDb.prepare(`
        SELECT u.email, u.phone 
        FROM users u 
        WHERE u.tenant_id = ? AND u.role = 'owner' 
        LIMIT 1
      `).get(tenantId);

      if (!owner) return false;

      const tenantName = tenant?.name || tenantId;
      const subject = `Payment of ${amount} UGX failed`;
      const message = `
        Hello,
        
        Your payment of ${amount} UGX for ${tenantName} POS system has failed.
        
        Reason: ${reason}
        
        Please try again or contact support if the issue persists.
        
         You can retry payment at: ${this.baseUrl}/billing/payment-method
      `;

      // Send email
      if (owner.email) {
        await this.sendEmail(owner.email, subject, message);
      }

      // Send SMS
      if (owner.phone) {
        await this.sendSMS(owner.phone, `Payment of ${amount} UGX failed: ${reason}. Please retry payment.`);
      }

      return true;
    } catch (error) {
      console.error('Failed to send payment failed notification:', error);
      return false;
    }
  }

  /**
   * Mock email sending function
   * In production, integrate with SendGrid, AWS SES, etc.
   */
  async sendEmail(to, subject, body) {
    // Mock implementation - in production, replace with actual email service
    console.log(`📧 [EMAIL] To: ${to}`);
    console.log(`   Subject: ${subject}`);
    console.log(`   Body: ${body.substring(0, 100)}...`);
    
    // Simulate network delay
    await new Promise(resolve => setTimeout(resolve, 100));
    
    return { success: true, messageId: `mock_${Date.now()}` };
  }

  /**
   * Mock SMS sending function
   * In production, integrate with Twilio, Africa's Talking, etc.
   */
  async sendSMS(to, body) {
    // Mock implementation - in production, replace with actual SMS service
    console.log(`📱 [SMS] To: ${to}`);
    console.log(`   Body: ${body}`);
    
    // Simulate network delay
    await new Promise(resolve => setTimeout(resolve, 100));
    
    return { success: true, messageId: `mock_sms_${Date.now()}` };
  }
}

module.exports = new NotificationService();
const { WebSocketServer, WebSocket } = require('ws');
const { verifyToken } = require('../services/signupFlow');

let wss = null;
let heartbeatInterval = null;
const clients = new Map(); // tenantId -> Set of client objects

function initSocket(server) {
    // Prevent multiple initializations that would leak heartbeat intervals
    if (wss) {
        console.warn('⚠️ WebSocket server already initialized; skipping duplicate init');
        return wss;
    }

    wss = new WebSocketServer({ server });
    
    wss.on('connection', (ws, req) => {
        // Extract token from standard WebSocket subprotocol headers
        // Client-side implementation: new WebSocket(url, ["token", "ey..."]);
        const protocolHeader = req.headers['sec-websocket-protocol'] || '';
        const protocols = protocolHeader.split(',').map(s => s.trim());
        const tokenIndex = protocols.indexOf('token');

        let token = null;
        if (tokenIndex !== -1 && protocols.length > tokenIndex + 1) {
            token = protocols[tokenIndex + 1];
        }

        const url = new URL(req.url, `http://${req.headers.host}`);
        const clientId = url.searchParams.get('clientId'); // Non-sensitive ID is fine here

        if (!token) {
            console.warn('⚠️ WebSocket connection attempt without token header');
            ws.close(1008, 'Token required');
            return;
        }

        let payload;
        try {
            payload = verifyToken(token);
        } catch (err) {
            console.warn('⚠️ WebSocket token verification error:', err.message);
            ws.close(1008, 'Invalid token');
            return;
        }

        if (!payload) {
            console.warn('⚠️ WebSocket connection attempt with invalid token');
            ws.close(1008, 'Invalid token');
            return;
        }
        
        const { tenantId } = payload;
        ws.tenantId = tenantId;
        ws.clientId = clientId;
        
        // Add to tenant group
        if (!clients.has(tenantId)) {
            clients.set(tenantId, new Set());
        }
        clients.get(tenantId).add(ws);
        
        console.log(`🔌 WebSocket connected: Tenant ${tenantId} (Client ${clientId})`);
        
        ws.on('close', () => {
            if (clients.has(tenantId)) {
                clients.get(tenantId).delete(ws);
                if (clients.get(tenantId).size === 0) {
                    clients.delete(tenantId);
                }
            }
            console.log(`🔌 WebSocket disconnected: Tenant ${tenantId}`);
        });
        
        // Keep-alive
        ws.on('pong', () => {
            ws.isAlive = true;
        });
        ws.isAlive = true;
    });
    
    // Heartbeat to detect stale connections
    heartbeatInterval = setInterval(() => {
        wss.clients.forEach((ws) => {
            if (ws.isAlive === false) return ws.terminate();
            ws.isAlive = false;
            try {
                ws.ping();
            } catch {
                ws.terminate();
            }
        });
    }, 30000);

    wss.on('close', () => {
        if (heartbeatInterval) {
            clearInterval(heartbeatInterval);
            heartbeatInterval = null;
        }
    });
    
    return wss;
}

/**
 * Broadcast a message to all clients of a tenant except the sender
 */
function broadcast(tenantId, senderClientId, message) {
    if (!clients.has(tenantId)) return;
    
    const payload = JSON.stringify(message);
    let count = 0;
    
        clients.get(tenantId).forEach(client => {
            if (client.clientId !== senderClientId && client.readyState === WebSocket.OPEN) {
                try {
                    client.send(payload);
                    count++;
                } catch (err) {
                    console.warn(`⚠️ Failed to send to client ${client.clientId}:`, err.message);
                }
            }
        });
        
    
    if (count > 0) {
        console.log(`📢 Broadcasted to ${count} clients in Tenant ${tenantId}`);
    }
}

/**
 * Close WebSocket server and cleanup resources
 */
function closeSocket() {
    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
    if (wss) {
        wss.close();
        wss = null;
    }
    clients.clear();
}

module.exports = {
    initSocket,
    closeSocket,
    broadcast
};

# 🚀 Multi-Tenant Offline-First POS System

A production-grade, high-performance Point of Sale (POS) system designed for retail environments. Built with a focus on **reliability**, **offline resilience**, and **real-time business intelligence**.

---

## 🏗️ Architecture

The system follows a modern, distributed architecture that balances local performance with global visibility:

### 1. Multi-Tenant Isolation (OLTP)
- **Database-per-Tenant**: Each shop has its own dedicated SQLite database.
- **Physical Isolation**: Tenant data is never co-mingled at the storage layer, ensuring maximum security and easy backups.
- **Connection Pooling**: A smart LRU (Least Recently Used) cache manages database connections to keep memory usage low while scaling to thousands of tenants.

### 2. Offline-First Sync Engine
- **Local Persistence**: The frontend uses **IndexedDB** to store products and capture sales even when the internet is down.
- **Conflict Resolution**: Uses a **Vector Clock** based synchronization feed to merge changes from multiple devices (e.g., two cashiers in one shop) without data loss.
- **Background Sync**: An optimistic synchronization layer pushes changes to the server automatically when connectivity returns.

### 3. Centralized Analytics (OLAP)
- **Event-Driven Ingestion**: As sales are synced, a centralized analytics engine ingests data into a dedicated reporting store.
- **Materialized Views**: Daily rollups and product performance stats are pre-calculated for sub-10ms dashboard load times.
- **Tenant vs. Admin Scoping**: Strict row-level security ensures shop owners only see their data, while super-admins get a "Control Plane" view across the entire platform.

---

## ✨ Key Features

### 🛒 Retail Execution
- **Barcode Scanning**: High-performance camera-based scanning (via `html5-qrcode`) with O(1) lookups in IndexedDB.
- **Real-Time Updates**: Instant UI state synchronization across devices via **WebSockets**.
- **Inventory Management**: Automated stock tracking with low-stock alerts and a real-time notification badge.

### 📊 Business Intelligence
- **Interactive Dashboards**: Modern visualizations using `recharts` for revenue trends and top products.
- **PDF Reporting**: Professional End-of-Day (EOD) reports generated on the fly via `pdfkit`.
- **Global Control Plane**: A dedicated dashboard for platform owners to monitor top tenants and global revenue growth.

---

## 🛠️ Technical Stack

- **Frontend**: React (Hooks, Context), IndexedDB, WebSockets (ws), Recharts, HTML5-QRCode.
- **Backend**: Node.js, Express, Better-SQLite3 (WAL mode enabled), JWT Auth, PDFKit.
- **State Management**: MobX-inspired custom stores for predictable offline state.
- **Security**: Bcrypt password hashing, Tenant-scoped JWTs, and isolated database paths.

---

## 🚦 Getting Started

### Prerequisites
- Node.js (v18+)
- npm

### Installation

1. **Install Server Dependencies**:
   ```bash
   cd server
   npm install
   ```

2. **Install Client Dependencies**:
   ```bash
   cd client
   npm install
   ```

3. **Initialize Databases**:
   ```bash
   cd server
   node scripts/seed_admin.js
   ```

### Running the System

1. **Start the Backend**:
   ```bash
   cd server
   npm run dev
   ```

2. **Start the Frontend**:
   ```bash
   cd client
   npm start
   ```

3. **Access the Interfaces**:
   - **Cashier POS**: [http://localhost:3000/login](http://localhost:3000/login)
   - **Global Admin Portal**: [http://localhost:3000/admin](http://localhost:3000/admin)

---

## 🔐 Admin Credentials (Default)
- **Email**: `admin@pos.com`
- **Password**: `admin-password`

---

## 🛡️ Reliability Guarantees
- **ACID Compliant**: Local and remote transactions use SQLite/IndexedDB transactional guarantees.
- **Graceful Shutdown**: The server handles `SIGTERM` to safely close all active tenant database connections.
- **Auto-Cleanup**: Background workers automatically close idle database connections to reclaim system resources.

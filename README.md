# WorkPulse Biometric Bridge

Production-grade local proxy, HTTP listener, and offline queue buffer daemon to synchronize offline biometric attendance terminals (using plain HTTP/ADMS Push) with the cloud-hosted WorkPulse server on Vercel.

---

## 1. Directory Structure

```text
workpulse-biometric-bridge/
├── src/
│   ├── app.js          # Main Express server, health routes, and shutdown hooks
│   ├── config.js       # Environment configuration loading & validation
│   ├── logger.js       # Winston structured JSON logging with daily rotates
│   ├── queue.js        # Atomic file-based queue lifecycle operations (FIFO)
│   └── syncWorker.js   # Background cron forwarder with network backoff & retries
├── logs/               # Automated rotating log files directory
├── queue/              # Buffering directory containing raw queued JSON requests
├── .env                # Config variables (port, target URL, intervals)
└── package.json        # Dependencies (Express, Axios, Winston, Dotenv)
```

---

## 2. Installation Guide

### Prerequisites
*   Node.js (v18 or higher recommended)
*   pnpm or npm package manager
*   **Administrator Privileges** on Windows (to bind the local port `80`)

### Installation Steps
1.  Open your command prompt or terminal **as Administrator**.
2.  Navigate to the bridge directory:
    ```bash
    cd "C:\Users\Acer\OneDrive\Documents\Attendence System\workpulse-biometric-bridge"
    ```
3.  Install dependencies:
    ```bash
    pnpm install
    # or: npm install
    ```
4.  Configure the settings in `.env`. Verify that `CLOUD_URL` points to your deployed Vercel domain (`https://workpulse-dszi.vercel.app`).

---

## 3. Deployment & Start Instructions

### Starting Locally (Developer Mode)
```bash
npm run dev
```

### Starting in Production Mode (Foreground Process)
Ensure port `80` is free on your system and run:
```bash
npm start
```

### Running as a Windows Service (Service Mode)
To keep the bridge running in the background automatically when the server boots:
1.  Install `node-windows` globally: `npm i -g node-windows`
2.  Use the service utility script to register:
    ```bash
    node service/install.js
    ```
3.  To remove the service:
    ```bash
    node service/uninstall.js
    ```

---

## 4. Testing & Verification Guide

### 4.1 Verify Bridge Status
Open your browser and navigate to the bridge local server address:
*   **Status Endpoint**: `http://localhost/status`
    *   *Returns*: JSON status of the queue sizes (pending, failed) and connection indicators.
*   **Healthcheck**: `http://localhost/health`
*   **Metrics**: `http://localhost/metrics`

### 4.2 Simulated Device Heartbeat Test
You can simulate a biometric machine pinging the bridge by running this `curl` command:
```bash
curl -X GET "http://localhost/iclock/cdata?SN=TEST-SN-1001&options=all"
```
*   **Expected Response**: `OK` (HTTP 200)
*   **Verification**: Check `./logs/` folder to see the JSON logs confirming the request was recorded, and `./queue/` to see that it was successfully forwarded to Vercel.

---

## 5. Recovery & Troubleshooting

### Automatic Startup Recovery
If the server machine encounters a sudden power outage or unexpected shutdown, the queue lifecycle handles recovery automatically:
*   On startup, `queue.recoverQueue()` searches for any files that were in the `processing` state and moves them back to `pending`.
*   Any incomplete `.tmp` file writes are safely deleted to prevent database corruption.
*   The sync worker resumes processing in the exact chronological order of the original timestamps, preserving FIFO integrity.

### Troubleshooting Port 80 Conflicts
If the bridge fails to start with error `EADDRINUSE: address already in use :::80`, another Windows service is using port 80:
1.  Open Command Prompt as Admin and find the process holding port 80:
    ```cmd
    netstat -ano | findstr :80
    ```
2.  Common culprits are IIS (Internet Information Services) or the SQL Server Reporting Service. You can disable them or change the `PORT=8080` in `.env` (note that the biometric device must then be updated to port `8080`).

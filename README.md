
MADARA SESSION GENERATOR

Pair a WhatsApp account with Pair Code or QR and download a temporary  creds.json  session file.

Render

Create a Render Web Service from this repository.
Build command:  npm install 
Start command:  npm start 
Health endpoint:  /health 

The app uses  PORT  supplied by Render (fallback 10000). Render Blueprint config is  render.yaml .

Local

Node.js 20+ is recommended:

 
npm install
npm start
 

Open  http://localhost:10000 .

Temporary session data is stored under  sessions/  and is deleted after one successful credential download or after the 10-minute TTL. Credentials are highly sensitive; use a private deployment, never expose them, and download only accounts you own or are authorized to administer. This build has not been tested with a real WhatsApp account yet.

MADARA SESSION GENERATOR

A lightweight web app to pair a WhatsApp account and download its temporary  creds.json  for a bot session.

Deploy on Render

Upload this project to a private GitHub repository (recommended) or your own repository.
In Render, create New → Web Service and connect the repository.
Render detects  render.yaml ; build command is  npm install , start command is  npm start .
The app uses  process.env.PORT  and listens on  0.0.0.0 .
Visit the deployed URL, choose Pair Code or QR, link the WhatsApp device, then download  creds.json .

Run locally

Requires Node.js 20+.

 
npm install
npm start
 

Then open  http://localhost:10000 .

Temporary session behavior

Session files are created under  sessions/  with restrictive directory permissions.
Files are deleted after a successful download or when the 10-minute temporary job expires.
Download uses a random, one-time bearer token returned only to the initiating browser.
No groups are joined, no newsletters/channels are followed, and no WhatsApp messages are sent.
The  creds.json  file is sensitive: do not share it or expose it in public repositories.

Environment options

 PORT : HTTP listen port (default  10000 , Render sets this automatically).
 SESSION_TTL_MS : temporary session lifetime in milliseconds (default 600000 = 10 minutes).
 LOG_LEVEL : Baileys logger level (default  silent ).

Compatibility note

This project currently pins Baileys  6.7.24 . It has not been live-tested against the user's specific WhatsApp account or MADARA BOT runtime. If MADARA uses a different Baileys major/release, verify the exported credentials in a disposable test session before replacing a production session.

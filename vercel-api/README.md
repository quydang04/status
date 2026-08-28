# Status API on Vercel

This project exposes one public endpoint: `/api/status`.

It keeps the UptimeRobot API key on Vercel, reads monitor status plus 30-day uptime, and returns only safe data for the public status page. Responses are cached by Vercel's CDN for five minutes.

## Deploy without connecting a repository

1. Create a Vercel account and install the Vercel CLI once:

   ```powershell
   npm install --global vercel
   ```

2. From this `vercel-api` folder, log in and deploy:

   ```powershell
   vercel login
   vercel
   ```

   Answer `No` when asked to link an existing Git repository. Accept the default project name or use `quydang-status-api`.

3. In the Vercel project, open **Settings → Environment Variables** and add:

   - `UPTIMEROBOT_API_KEY`: the **Read-only API Key** from UptimeRobot.
   - `STATUS_MONITORS` (optional): `Website,Blog,API,CDN & Assets`.

4. Deploy again so the secret is available:

   ```powershell
   vercel --prod
   ```

5. Copy the final endpoint, for example:

   ```text
   https://quydang-status-api.vercel.app/api/status
   ```

6. Put that URL in `../status-config.js` as `window.STATUS_API_URL` and publish the static status page as usual.

Do not add a real key to `.env.example`, `status-config.js`, GitHub, or a chat message.

// Replace with your Google OAuth 2.0 Client ID
// Create one at https://console.cloud.google.com → APIs & Services → Credentials → OAuth 2.0 Client ID
// Add your app's origin to "Authorized JavaScript origins"
export const GOOGLE_CLIENT_ID = '754067982005-lqajl3q4l2edhf2o8on06tc321848qv9.apps.googleusercontent.com';

/** An API key of the same Google Cloud project (2026-12-07), for reading
 *  files made public on Drive without signing in (services/driveLink.ts).
 *  Public by design, as any key a web page uses; what guards it is set in the
 *  console: APIs restricted to the Google Drive API, and websites to Cadence's
 *  origins — https://batpapa.github.io/*, http://localhost:3002/* (the dev
 *  server), https://localhost/* (the Android app's WebView). A new origin
 *  that reads Drive links has to be added there. */
export const GOOGLE_API_KEY = 'AIzaSyDU9scNYe6fx0_IqnNQB5zp0fu5--Hls2w';

/** Where people reach the author: the About box, and the screens that say a
 *  problem needs a person (identityRenameScreen.tsx). One place, one address. */
export const CONTACT_EMAIL = 'antl@hotmail.fr';

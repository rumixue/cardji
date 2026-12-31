'use strict';
/* Build-time configuration for CardJi.
 *
 * PROXY MODE (public demo, default here):
 *   useProxy: true -> every model call goes to the same-origin endpoint
 *   /api/v1/chat/completions (a Cloudflare Pages Function, see functions/).
 *   The real API key sits in the Pages project's environment variables and
 *   never reaches the browser. No key is needed from visitors.
 *
 * DIRECT MODE (local experiment / bring-your-own-key):
 *   useProxy: false, aiBase: 'https://agi.tongji.edu.cn/v1', aiModel: 'DeepSeek-V4.1-Flash'
 *   and let each user paste their key in the Settings drawer (stored in
 *   sessionStorage, tab-scoped). Putting a key in aiKey below ships it to
 *   every visitor of the page - avoid that on a public site.
 */
window.CARDJI_CONFIG = {
  useProxy: true,   // true -> /api/v1 on this same origin (Cloudflare Pages Function)
  aiKey: '',        // direct mode only; must stay '' on a public deployment
  aiBase: '',       // '' -> '/api/v1' in proxy mode, else built-in default
  aiModel: ''       // '' -> server env AI_MODEL (proxy) / built-in default
};

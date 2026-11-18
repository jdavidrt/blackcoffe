// Toggle between local and production server
const USE_LOCAL_SERVER = false; // Set to false for production

export const API_CONFIG = {
  // Tigo mobile data blocks *.onrender.com; api.blackcofee.com is coffeserver behind the
  // Cloudflare proxy. coffeserver.onrender.com keeps working (Sígale, open tabs).
  RENDER_SERVER: USE_LOCAL_SERVER ? 'http://localhost:25060' : 'https://api.blackcofee.com',
  LOCAL_HOST: 'http://localhost:25060'
};

export const getApiUrl = (endpoint) => `${API_CONFIG.RENDER_SERVER}${endpoint}`;
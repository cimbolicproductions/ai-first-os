"use strict";

const { sign } = require("node:crypto");
const { readFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SHEETS_URL = "https://sheets.googleapis.com/v4/spreadsheets/";
const READ_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const DIRECT_UNAVAILABLE = "GOOGLE_SHEETS_UNAVAILABLE";
const QUOTA_REASON = /^(?:user_?rate_?limit_?exceeded|rate_?limit_?exceeded|quota_?exceeded|resource_exhausted)$/i;
const unavailable = status => Object.assign(new Error("Direct Google Sheets access is unavailable."), {
  code: DIRECT_UNAVAILABLE, status,
});
const invalidResponse = () => Object.assign(new Error("Google Sheets returned an invalid response."), { code: "GOOGLE_SHEETS_RESPONSE" });

function isCredential(value) {
  const keys = value?.type === "authorized_user" ? ["client_id", "client_secret", "refresh_token"]
    : value?.type === "service_account" ? ["client_email", "private_key"] : [];
  return keys.length > 0 && keys.every(key => typeof value[key] === "string" && value[key].trim());
}

function loadGoogleSheetsCredential({ credentialsFile, env = process.env, homeDir = os.homedir() } = {}) {
  const gcloudDir = env.CLOUDSDK_CONFIG || (env.APPDATA ? path.join(env.APPDATA, "gcloud") : path.join(homeDir, ".config", "gcloud"));
  const file = credentialsFile || env.GOOGLE_APPLICATION_CREDENTIALS || path.join(gcloudDir, "application_default_credentials.json");
  try {
    const credential = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return isCredential(credential) ? credential : null;
  } catch {
    return null;
  }
}

function tokenForm(credential, now) {
  if (credential.type === "authorized_user") {
    const { client_id, client_secret, refresh_token } = credential;
    return new URLSearchParams({ grant_type: "refresh_token", client_id, client_secret, refresh_token });
  }
  const encode = object => Buffer.from(JSON.stringify(object)).toString("base64url");
  const iat = Math.floor(now() / 1000);
  const claims = { iss: credential.client_email, scope: READ_SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 };
  const assertion = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}`;
  try {
    const signature = sign("RSA-SHA256", Buffer.from(assertion), credential.private_key).toString("base64url");
    return new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${assertion}.${signature}` });
  } catch {
    throw unavailable();
  }
}

function isQuota(error) {
  return QUOTA_REASON.test(error?.status) || [error?.errors, error?.details].some(entries =>
    Array.isArray(entries) && entries.some(entry => QUOTA_REASON.test(entry?.reason)));
}

function createGoogleSheetsTransport({ credential, fetchImpl = fetch, wait = sleep, now = Date.now, random = Math.random } = {}) {
  if (!isCredential(credential)) return null;
  let token;
  let pendingToken;

  async function requestJson(url, options = {}) {
    for (let attempt = 0; ; attempt++) {
      let response;
      let body;
      let retryable;
      try {
        response = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(10000) });
        body = await response.json();
      } catch (error) {
        if (response?.ok && error instanceof SyntaxError) throw invalidResponse();
        retryable = !response || response.ok;
      }
      if (response?.ok && !retryable) return body;
      const status = response?.status;
      if (status === 400 && !options.method) throw invalidResponse();
      retryable ||= status === 408 || status === 429 || status >= 500 || (status === 403 && isQuota(body?.error));
      const retryAfter = response?.headers.get("retry-after");
      if (!retryable || attempt === 3) throw unavailable(status);
      const serverDelay = retryAfter && (Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now());
      await wait(Math.min(60000, Math.max(1000 * 2 ** attempt + Math.floor(1000 * random()), serverDelay || 0)));
    }
  }

  async function refreshToken() {
    const grant = await requestJson(TOKEN_URL, { method: "POST", body: tokenForm(credential, now) });
    const lifetime = Number(grant?.expires_in) * 1000;
    if (typeof grant?.access_token !== "string" || !/^[\x21-\x7e]+$/.test(grant.access_token) || !Number.isFinite(lifetime) || lifetime <= 0) {
      throw unavailable();
    }
    token = { value: grant.access_token, renewAt: now() + lifetime - Math.min(60000, lifetime / 2) };
    return token;
  }

  function accessToken() {
    if (token && now() < token.renewAt) return token;
    pendingToken ||= refreshToken().finally(() => { pendingToken = null; });
    return pendingToken;
  }

  async function get(url) {
    const headers = {};
    if (/^[a-z0-9-]+$/.test(credential.quota_project_id || "")) headers["x-goog-user-project"] = credential.quota_project_id;
    const current = await accessToken();
    try {
      return await requestJson(url, { headers: { ...headers, authorization: `Bearer ${current.value}` } });
    } catch (error) {
      if (error.status !== 401) throw error;
      if (token === current) token = null;
      const refreshed = await accessToken();
      return requestJson(url, { headers: { ...headers, authorization: `Bearer ${refreshed.value}` } });
    }
  }

  return {
    forBoard(boardId) {
      const base = `${SHEETS_URL}${encodeURIComponent(boardId)}`;
      return {
        async getMetadata() {
          const result = await get(`${base}?fields=sheets(properties(title,gridProperties(rowCount,columnCount)))`);
          if (!Array.isArray(result?.sheets)) throw invalidResponse();
          return result;
        },
        async readRange(title, range) {
          const a1 = `'${title.replaceAll("'", "''")}'!${range}`;
          const result = await get(`${base}/values/${encodeURIComponent(a1)}?majorDimension=ROWS&fields=range,values`);
          if (typeof result?.range !== "string" || (result.values !== undefined
              && (!Array.isArray(result.values) || result.values.some(row => !Array.isArray(row))))) throw invalidResponse();
          return result.values || [];
        },
      };
    },
  };
}

module.exports = { createGoogleSheetsTransport, loadGoogleSheetsCredential, DIRECT_UNAVAILABLE };

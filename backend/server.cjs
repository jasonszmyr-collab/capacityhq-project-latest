const express = require("express");
const cors = require("cors");
const http = require("http");
const WebSocket = require("ws");
const crypto = require("crypto");

console.log("====================================");
console.log("RUNNING SERVER:", __filename);
console.log("====================================");

const app = express();
const PORT = process.env.PORT || 3000;
const DEVICE_ID = "HP-001";

const DEVICE_PAIRING_SECRETS = (() => {
  try {
    return JSON.parse(
      process.env.DEVICE_PAIRING_SECRETS || "{}"
    );
  } catch (error) {
    console.error(
      "Invalid DEVICE_PAIRING_SECRETS configuration"
    );

    return {};
  }
})();

const AUTO_CONTROL_SECRET =
  process.env.AUTO_CONTROL_SECRET || "";

app.use(cors());
app.use(express.json());

// =========================================================
// OTA FILE HOSTING
// =========================================================

app.use(express.static("public"));

// =========================================================
// IN-MEMORY DATABASE
// =========================================================

const deviceStatus = new Map();
const commandsByDevice = new Map();
// Credentials stay private, in memory only, until replacement/cancellation/delivery.
const queuedAuthority = new WeakMap();

function makeId(prefix = "id") {
  return `${prefix}-${Math.random()
    .toString(36)
    .slice(2, 10)}-${Date.now()}`;
}

// =========================================================
// SUPABASE USER AUTHENTICATION
// Validates mobile/dashboard Bearer tokens before allowing
// protected cloud API operations.
// =========================================================

const SUPABASE_URL =
  process.env.SUPABASE_URL || "https://xkgiovddglqxcruwabtm.supabase.co";

const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || "";

function hashPairingCode(pairingCode) {
  return crypto
    .createHash("sha256")
    .update(String(pairingCode).trim().toUpperCase())
    .digest("hex");
}

const { createFactoryRegistry } = require("./factory-registry.cjs");
const { createSetupAccess } = require("./setup-access.cjs");
// Enable only after the matching SQL and all serving backend instances are ready.
const operationGates = process.env.HANDOVER_GATES_ENABLED === "true"
  ? require("./handover-access.cjs").createOperationGates({supabaseUrl:SUPABASE_URL,
      anonKey:process.env.SUPABASE_ANON_KEY || "",serviceKey:SUPABASE_SERVICE_ROLE_KEY,
      fetchImpl:(...args)=>fetch(...args)}) : null;
const phoneSetup = createSetupAccess({
  ...(operationGates ? {authorizeGate:({deviceId,token,expectedGeneration}) =>
    operationGates.user({deviceId,token,channel:"setup",expectedGeneration})} : {}),
  getState: id => getDeviceState(id),
  checkAuthority: ({deviceId, userId, token}) =>
    checkActorAuthority({kind: "user", userId, token}, deviceId, ["admin"])
});
// Deliberately independent of ordinary control/setup routes; defaults disabled.
const handoverDelivery = process.env.HANDOVER_TRANSPORT_ENABLED === "true" &&
    process.env.HANDOVER_GATES_ENABLED === "true" && process.env.DEVICE_REGISTRY_ENABLED === "true"
  ? require("./handover-delivery.cjs").createHandoverDelivery({supabaseUrl:SUPABASE_URL,
      serviceKey:SUPABASE_SERVICE_ROLE_KEY,fetchImpl:(...args)=>fetch(...args)}) : null;
const heartbeatPersistence =
  require("./heartbeat-persistence.cjs").createHeartbeatPersistence({
    supabaseUrl: SUPABASE_URL,
    serviceKey: SUPABASE_SERVICE_ROLE_KEY,
    fetchImpl: (...args) => fetch(...args)
  });

const factoryRegistry = createFactoryRegistry({
  supabaseUrl: SUPABASE_URL,
  serviceKey: SUPABASE_SERVICE_ROLE_KEY,
  anonKey: process.env.SUPABASE_ANON_KEY || "",
  legacySecrets: DEVICE_PAIRING_SECRETS,
  enabled: process.env.DEVICE_REGISTRY_ENABLED === "true",
  factorySecret: process.env.FACTORY_PROVISIONING_SECRET || "",
  legacyTelemetryIds: (process.env.LEGACY_TELEMETRY_DEVICE_IDS || "")
    .split(",").map(id => id.trim()).filter(Boolean)
});
const requireDevicePairingAuth = factoryRegistry.requirePairingAuth;
app.post("/api/factory/devices", factoryRegistry.register);
app.post("/api/factory/devices/migrate", factoryRegistry.migrate);

async function requireSupabaseAuth(req, res, next) {
  const authorization =
    typeof req.headers.authorization === "string"
      ? req.headers.authorization.trim()
      : "";

  if (!authorization.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      error: "Authentication required"
    });
  }

  const token = authorization.slice(7).trim();

  if (!token) {
    return res.status(401).json({
      success: false,
      error: "Authentication required"
    });
  }

  try {
    const response = await fetch(
      `${SUPABASE_URL}/auth/v1/user`,
      {
        method: "GET",
                headers: {
          Authorization: `Bearer ${token}`,
          apikey: process.env.SUPABASE_ANON_KEY || ""
        }
      }
    );

                if (!response.ok) {
      return res.status(401).json({
        success: false,
        error: "Invalid or expired authentication"
      });
    }

    const user = await response.json();

    if (!user?.id) {
      return res.status(401).json({
        success: false,
        error: "Invalid authentication"
      });
    }

    req.user = user;
      req.accessToken = token;
      next();
  } catch (error) {
    console.error(
      "Supabase authentication verification failed:",
      error instanceof Error ? error.message : "Unknown error"
    );

    return res.status(503).json({
      success: false,
      error: "Authentication service unavailable"
    });
  }
}

const preferencesAuto = process.env.DEVICE_PREFERENCES_ENABLED === "true"
  ? require("./preference-auto.cjs").createPreferenceAuto({supabaseUrl: SUPABASE_URL,
      serviceKey: SUPABASE_SERVICE_ROLE_KEY, fetchImpl: (...args) => fetch(...args)}) : null;

function automaticMovementEnabledForDevice(deviceId) {
  const benchDevice = process.env.AUTO_PREFERENCE_BENCH_DEVICE_ID;
  if (benchDevice === undefined) return process.env.AUTO_PREFERENCE_COMMANDS_ENABLED === "true";
  // An invalid explicit scope disables AUTO rather than falling back to service-wide movement.
  return /^HP-[0-9]{3,6}$/.test(benchDevice) && Number(benchDevice.slice(3)) > 0 && deviceId === benchDevice;
}

// Versioned preferences: adopted only through the separately reviewed cutover.
// Default OFF; enabling this alone does not make handover or AUTO ready.
if (process.env.DEVICE_PREFERENCES_ENABLED === "true") {
  const preferences = require("./preference-authority.cjs").createPreferenceAuthority({
    supabaseUrl: SUPABASE_URL, anonKey: process.env.SUPABASE_ANON_KEY || "",
    automaticMovementEnabled: automaticMovementEnabledForDevice,
    fetchImpl: (...args) => fetch(...args)
  });
  app.get("/api/device/:deviceId/preferences", requireSupabaseAuth, preferences.get);
  app.post("/api/device/:deviceId/preferences", requireSupabaseAuth, preferences.write);
}

// Keep API routing available during recovery; stop only NEW transfers on rollback.
// Both flags default off. Database policy independently defaults to disabled.
if (process.env.HANDOVER_APP_API_ENABLED === "true" &&
    process.env.HANDOVER_GATES_ENABLED === "true" &&
    process.env.HANDOVER_TRANSPORT_ENABLED === "true" &&
    process.env.DEVICE_REGISTRY_ENABLED === "true") {
  const appHandover = require("./handover-app.cjs").createHandoverApp({
    supabaseUrl: SUPABASE_URL, anonKey: process.env.SUPABASE_ANON_KEY || "",
    newTransfers: process.env.HANDOVER_APP_NEW_TRANSFERS_ENABLED === "true" && process.env.DEVICE_PREFERENCES_ENABLED === "true",
    fetchImpl: (...args) => fetch(...args)
  });
  app.get("/api/handover/capabilities", requireSupabaseAuth, appHandover.capabilities);
  app.get("/api/handover/invitations", requireSupabaseAuth, appHandover.list);
  app.post("/api/handover/invitations", requireSupabaseAuth, appHandover.create);
  app.post("/api/handover/accept", requireSupabaseAuth, appHandover.accept);
  app.get("/api/handover/invitations/:invitationId", requireSupabaseAuth, appHandover.status);
  app.post("/api/handover/invitations/:invitationId/confirm", requireSupabaseAuth, appHandover.confirm);
  app.post("/api/handover/invitations/:invitationId/cancel", requireSupabaseAuth, appHandover.cancel);
} else {
  app.get("/api/handover/capabilities", requireSupabaseAuth, (_req,res) => {
    res.setHeader?.("Cache-Control", "no-store");
    res.json({available:false,canStart:false});
  });
}

function requireAutoControlAuth(req, res, next) {
  const providedSecret =
    typeof req.headers["x-honorpole-auto-secret"] === "string"
      ? req.headers["x-honorpole-auto-secret"].trim()
      : "";

  if (
    !AUTO_CONTROL_SECRET ||
    !providedSecret ||
    providedSecret !== AUTO_CONTROL_SECRET
  ) {
    return res.status(401).json({
      success: false,
      error: "AUTO authentication required"
    });
  }

  next();
}

// =========================================================
// HEALTH
// =========================================================

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "HonorPole Render Server",
    deviceId: DEVICE_ID,
    timestamp: Date.now()
  });
});

// =========================================================
// DEVICE AUTHORIZATION
// Confirms that the authenticated Supabase user has a
// device_users membership for the requested HonorPole.
// Supabase RLS limits the query to the caller's own rows.
// =========================================================

async function requireDeviceAccess(req, res, next) {
  const deviceId =
  typeof req.params.deviceId === "string" &&
  req.params.deviceId.trim()
    ? req.params.deviceId.trim()
    : typeof req.body?.device_id === "string" &&
        req.body.device_id.trim()
      ? req.body.device_id.trim()
      : typeof req.body?.deviceId === "string" &&
          req.body.deviceId.trim()
        ? req.body.deviceId.trim()
        : DEVICE_ID;

  if (!deviceId) {
    return res.status(404).json({
      success: false,
      error: "Device not found"
    });
  }

  if (!req.accessToken || !req.user?.id) {
    return res.status(401).json({
      success: false,
      error: "Authentication required"
    });
  }

  try {
    const url =
      `${SUPABASE_URL}/rest/v1/device_users` +
      `?device_id=eq.${encodeURIComponent(deviceId)}` +
      `&user_id=eq.${encodeURIComponent(req.user.id)}` +
      `&select=device_id,user_id,role`;

    const response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${req.accessToken}`,
        apikey: process.env.SUPABASE_ANON_KEY || ""
      }
    });

    if (!response.ok) {
      console.error(
        "Device authorization lookup failed:",
        response.status
      );

      return res.status(503).json({
        success: false,
        error: "Authorization service unavailable"
      });
    }

    const memberships = await response.json();

    if (!Array.isArray(memberships) || memberships.length === 0) {
      return res.status(403).json({
        success: false,
        error: "Not authorized for this device"
      });
    }

    const membership = memberships.find(row =>
      row?.device_id === deviceId && row?.user_id === req.user.id);
    if (!membership) {
      return res.status(403).json({success: false, error: 'Not authorized for this device'});
    }
    req.deviceMembership = membership;
    next();
  } catch (error) {
    console.error(
      "Device authorization verification failed:",
      error instanceof Error ? error.message : "Unknown error"
    );

    return res.status(503).json({
      success: false,
      error: "Authorization service unavailable"
    });
  }
}

// Explicitly shared viewers can control their assigned pole; sharing stays admin-only.
function requireDeviceCommandAccess(req, res, next) {
  if (!['admin', 'viewer'].includes(req.deviceMembership?.role)) {
    return res.status(403).json({success: false, error: 'Device control permission required'});
  }
  next();
}

// =========================================================
// DEVICE STATE
// One independent state object per HonorPole
// =========================================================

const states = new Map();

function createDeviceState(deviceId) {
  return {
    // Device
    deviceId,

    // Connection
    online: false,
    lastSeen: null,

    // Motion
    motor: "STOP",
    state: "IDLE",
    status: "idle",

    // Position
    position: 0,
    target: 0,
    full: 8000,
    half: 4000,
    percent: 0,
    calibrated: false,

    // Network
    firmware: "4.0.0",
    wifi: false,
    ip: "",
    rssi: 0,

    freeMemory: 0,
    uptime: 0,

    // Command delivery
    commandPending: false,
    commandId: null,
    commandSource: null,
    commandCreatedAt: null,
    commandDeliveredAt: null,
    commandResult: null
  };
}

function getDeviceState(deviceId) {
  if (!states.has(deviceId)) {
    states.set(
      deviceId,
      createDeviceState(deviceId)
    );
  }

  return states.get(deviceId);
}

// Keep HP-001 initialized so the existing prototype
// continues to work during the multipole conversion.
const state = getDeviceState(DEVICE_ID);

// =========================================================
// SERVER + WEBSOCKET
// =========================================================

const server = http.createServer(app);

// Authenticate upgrades and revalidate every telemetry delivery. Keep credentials
// private to the connection lifecycle; never log URLs or persist bearer tokens.
const webSocketAccess = new WeakMap();
const WS_ACCESS_RECHECK_MS = 10000;

async function checkWebSocketAccess(token, deviceId, expectedUserId) {
  try {
    // One shared deadline bounds the entire auth + membership check.
    const signal = AbortSignal.timeout(8000);
    const headers = {Authorization: `Bearer ${token}`, apikey: process.env.SUPABASE_ANON_KEY || ''};
    const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {headers, signal});
    if (!userResponse.ok) {
      return {status: [401, 403].includes(userResponse.status) ? 401 : 503};
    }
    const user = await userResponse.json();
    if (!user?.id || (expectedUserId && user.id !== expectedUserId)) return {status: 401};
    const membershipResponse = await fetch(`${SUPABASE_URL}/rest/v1/device_users` +
      `?device_id=eq.${encodeURIComponent(deviceId)}&user_id=eq.${encodeURIComponent(user.id)}` +
      '&select=device_id,user_id,role', {headers, signal});
    if (!membershipResponse.ok) return {status: 503};
    const rows = await membershipResponse.json();
    if (!Array.isArray(rows)) return {status: 503};
    if (!rows.some(row => row?.device_id === deviceId && row?.user_id === user.id)) return {status: 403};
    return {status: 200, userId: user.id};
  } catch {
    return {status: 503};
  }
}

async function authorizeWebSocket(info, done) {
  try {
    const url = new URL(info.req.url, 'http://localhost');
    const tokens = url.searchParams.getAll('token');
    const ids = url.searchParams.getAll('deviceId');
    if (url.pathname !== '/ws' || tokens.length !== 1 || !tokens[0].trim() ||
        ids.length !== 1 || !/^HP-[0-9]{3,6}$/.test(ids[0])) {
      return done(false, 401, 'WebSocket authentication required');
    }
    const result = await checkWebSocketAccess(tokens[0], ids[0]);
    if (result.status !== 200) {
      return done(false, result.status, result.status === 403
        ? 'Not authorized for this device' : 'WebSocket authentication unavailable or invalid');
    }
    info.req.honorPoleDeviceId = ids[0];
    webSocketAccess.set(info.req, {token: tokens[0], userId: result.userId, deviceId: ids[0]});
    return done(true);
  } catch {
    return done(false, 503, 'Authentication unavailable');
  }
}

// Coalesce pending telemetry, but never authorize a newer snapshot with an
// older membership read. Capture immutable bytes BEFORE each access check.
// A broadcast arriving during that check requires another check for its snapshot.
function refreshWebSocketAccess(ws, sendTelemetry = false) {
  const access = webSocketAccess.get(ws);
  if (!access || ws.readyState !== WebSocket.OPEN) return Promise.resolve();
  if (sendTelemetry) {
    access.telemetry = {payload: JSON.stringify({type: 'telemetry', deviceId: access.deviceId,
      data: {...getDeviceState(access.deviceId), deviceId: access.deviceId}})};
  }
  if (access.pending) return access.pending;
  access.pending = (async () => {
    try {
      while (webSocketAccess.get(ws) === access && ws.readyState === WebSocket.OPEN) {
        const telemetry = access.telemetry;
        const result = await checkWebSocketAccess(access.token, access.deviceId, access.userId);
        if (webSocketAccess.get(ws) !== access || ws.readyState !== WebSocket.OPEN) return;
        if (result.status !== 200) {
          webSocketAccess.delete(ws);
          ws.close(result.status === 503 ? 1013 : 1008,
            result.status === 503 ? 'Authorization unavailable' : 'Device access no longer authorized');
          return;
        }
        if (access.telemetry !== telemetry) continue;
        if (telemetry) {
          access.telemetry = null;
          ws.send(telemetry.payload);
        }
        // Preserve demand even if a transport callback synchronously refreshes.
        if (!access.telemetry) return;
      }
    } catch {
      if (webSocketAccess.get(ws) === access) {
        webSocketAccess.delete(ws);
        if (ws.readyState === WebSocket.OPEN) ws.close(1013, 'Authorization unavailable');
      }
    } finally {
      access.pending = null;
    }
  })();
  return access.pending;
}
const wss = new WebSocket.Server({server, verifyClient: authorizeWebSocket});

// =========================================================
// BROADCAST HELPER
// =========================================================

function broadcastState(deviceId = DEVICE_ID) {
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN && client.honorPoleDeviceId === deviceId) {
      void refreshWebSocketAccess(client, true);
    }
  });
}

// =========================================================
// WEBSOCKET CONNECTION
// =========================================================

wss.on("connection", (ws, req) => {
  const subscribedDeviceId = req?.honorPoleDeviceId;
  const access = req && webSocketAccess.get(req);
  if (req) webSocketAccess.delete(req);
  if (!access || access.deviceId !== subscribedDeviceId || !/^HP-[0-9]{3,6}$/.test(subscribedDeviceId || '')) {
    ws.close(1008, 'Authenticated device subscription required');
    return;
  }
  ws.honorPoleDeviceId = subscribedDeviceId;
  webSocketAccess.set(ws, access);
  console.log("WebSocket client connected");

  ws.isAlive = true;

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("close", () => {
    webSocketAccess.delete(ws);
    console.log("WebSocket client disconnected");
  });

  ws.on("error", () => {
    webSocketAccess.delete(ws);
    ws.terminate();
    console.error("WebSocket transport error");
  });

  return refreshWebSocketAccess(ws, true);
});

// Check idle connections too. A check takes at most eight seconds; telemetry
// deliveries always require their own fresh approval, even before this tick.
setInterval(() => {
  for (const ws of wss.clients) void refreshWebSocketAccess(ws);
}, WS_ACCESS_RECHECK_MS);

// =========================================================
// WEBSOCKET KEEPALIVE
// =========================================================

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) {
      return ws.terminate();
    }

    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

// =========================================================
// DEVICE OFFLINE DETECTION
// =========================================================

setInterval(() => {
  const now = Date.now();

  for (const [deviceId, state] of states.entries()) {
    if (
      state.online &&
      now - state.lastSeen > 15000
    ) {
      console.log("Device marked OFFLINE:", deviceId);

      state.online = false;

      broadcastState(deviceId);
    }
  }
}, 5000);

// =========================================================
// COMMAND VALIDATION
// =========================================================

const VALID_COMMANDS = new Set([
  "FULL",
  "HALF",
  "BOTTOM",
  "UP",
  "DOWN",
  "STOP",
  "CAL",
  "CANCEL",
  "STATUS",
  "RESET",
  "REBOOT"
]);

function normalizeCommand(command) {
  if (typeof command !== "string") {
    return null;
  }

  const normalized = command
    .trim()
    .toUpperCase();

  if (!VALID_COMMANDS.has(normalized)) {
    return null;
  }

  return normalized;
}

// =========================================================
// CENTRAL COMMAND QUEUE
// =========================================================

async function queueCommand(deviceId, command, source = "MANUAL", authority) {
  const targetDeviceId =
    typeof deviceId === "string" && deviceId.trim()
      ? deviceId.trim()
      : DEVICE_ID;

  const targetState = getDeviceState(targetDeviceId);
  const motor = normalizeCommand(command);

  if (!motor) {
    return null;
  }

  if (!preferencesAuto && authority?.kind === "auto" && motor !== "STOP" &&
      (authority.preferences !== undefined || process.env.AUTO_PREFERENCE_BENCH_DEVICE_ID !== undefined))
    return {denied:true,status:503,error:"Versioned AUTO preferences are unavailable"};
  if (preferencesAuto && authority?.kind === "auto" && motor !== "STOP" && !automaticMovementEnabledForDevice(targetDeviceId))
    return {denied:true,status:503,error:"Automatic movement is not enabled"};
  if (preferencesAuto && authority?.kind === "auto" && motor !== "STOP") {
    const beforePreferences = commandsByDevice.get(targetDeviceId);
    const grant = await preferencesAuto.check(targetDeviceId, authority.preferences);
    if (grant.status !== 200) return {denied:true,status:grant.status,error:"AUTO settings changed or are unavailable"};
    if (commandsByDevice.get(targetDeviceId)!==beforePreferences) return {denied:true,status:409,error:"Control changed during authorization"};
    authority={...authority,generation:grant.generation,preferences:{generation:authority.preferences.generation,revision:authority.preferences.revision}};
  }
  if (operationGates && motor !== "STOP") {
    const beforeAuthorization=commandsByDevice.get(targetDeviceId);
    const grant = authority?.kind === "auto"
      ? await operationGates.auto({deviceId:targetDeviceId})
      : authority?.kind === "user"
        ? await operationGates.user({deviceId:targetDeviceId,token:authority.token,channel:"command"})
        : {status:403};
    if (grant.status !== 200) return {denied:true,status:grant.status,
      error:grant.status===503 ? "Control authorization unavailable" : "Control unavailable during ownership or access change"};
    if (commandsByDevice.get(targetDeviceId)!==beforeAuthorization)
      return {denied:true,status:409,error:"Control changed during authorization; retry"};
    if (preferencesAuto && authority?.kind === "auto" && authority.preferences?.generation !== grant.generation)
      return {denied:true,status:409,error:"Ownership generation changed"};
    authority={...authority,generation:grant.generation};
  }

  // A STOP waiting for delivery must not be replaced by another phone.
  if (motor !== "STOP" && targetState.commandPending && targetState.motor === "STOP") {
    return null;
  }

  const commandId = makeId("cmd");
  const now = Date.now();

  targetState.motor = motor;
  targetState.status = "command_pending";

  targetState.commandPending = true;
  targetState.commandId = commandId;
  targetState.commandSource = source;
  targetState.commandCreatedAt = now;
  targetState.commandDeliveredAt = null;
  targetState.commandResult = null;

  const previous = commandsByDevice.get(targetDeviceId);
  if (previous) queuedAuthority.delete(previous);
  const queuedRecord = {
    commandId,
    motor,
    source,
    createdAt: now,
    deliveredAt: null,
    result: null
  };
  commandsByDevice.set(targetDeviceId, queuedRecord);
  if (authority) queuedAuthority.set(queuedRecord, authority);

  console.log("------------------------------------");
  console.log("COMMAND QUEUED");
  console.log("Device :", targetDeviceId);
  console.log("Command:", motor);
  console.log("Source :", source);
  console.log("ID     :", commandId);
  console.log("------------------------------------");

  broadcastState(targetDeviceId);

  return {
    commandId,
    motor,
    source,
    createdAt: now
  };
}

// =========================================================
// CONTROL API
// APP / AUTO / TEST SEND COMMAND
// =========================================================

// Authenticated, device-specific telemetry for the scheduled AUTO evaluator.
// Never fall back to HP-001 if a device_id is missing or invalid.
app.get("/auto/preference-devices", requireAutoControlAuth, async (_req,res) => {
  res.setHeader("Cache-Control","no-store");
  if(!preferencesAuto)return res.status(503).json({error:"Device preferences unavailable"});
  const result=await preferencesAuto.devices();
  if(result.status!==200)return res.status(result.status).json({error:"Device preferences unavailable"});
  return res.json(result.value);
});
app.get("/auto/preferences", requireAutoControlAuth, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const d=req.query.device_id;
  if(typeof d!=="string" || !/^HP-[0-9]{3,6}$/.test(d))return res.status(400).json({error:"Valid device ID required"});
  if(!preferencesAuto)return res.status(503).json({error:"Device preferences unavailable"});
  const result=await preferencesAuto.read(d);
  if(result.status!==200)return res.status(result.status).json({error:"Device preferences unavailable"});
  return res.json({...result.value,automatic_movement_enabled:automaticMovementEnabledForDevice(d)});
});
app.get("/auto/status", requireAutoControlAuth, (req, res) => {
  const deviceId = typeof req.query.device_id === "string"
    ? req.query.device_id.trim() : "";
  if (!/^HP-[0-9]{3,}$/.test(deviceId)) {
    return res.status(400).json({ error: "Valid device_id required" });
  }
  const targetState = getDeviceState(deviceId);
  res.json({
    deviceId,
    online: targetState.online === true,
    status: targetState.status,
    state: targetState.state,
    motor: targetState.motor,
    position: targetState.position,
    target: targetState.target,
    full: targetState.full,
    half: targetState.half,
    calibrated: targetState.calibrated === true,
    lastSeen: targetState.lastSeen,
    command: { pending: targetState.commandPending === true }
  });
});
app.post("/auto/control", requireAutoControlAuth, async (req, res) => {
  const body = req.body || {};

  const requestedCommand =
    body.motor ||
    body.command;

  const motor = normalizeCommand(requestedCommand);

  const snake = body.device_id;
  const camel = body.deviceId;
  if ((snake !== undefined && typeof snake !== 'string') ||
      (camel !== undefined && typeof camel !== 'string') ||
      (snake !== undefined && camel !== undefined && snake.trim() !== camel.trim())) {
    return res.status(400).json({success: false, error: 'Valid explicit device ID required'});
  }
  const deviceId = (snake ?? camel ?? '').trim();
  if (!/^HP-[0-9]{3,6}$/.test(deviceId)) {
    return res.status(400).json({success: false, error: 'Valid explicit device ID required'});
  }

  console.log("POST /auto/control");
  console.log("DEVICE:", deviceId);
  console.log("BODY:", body);

  if (!motor) {
    return res.status(400).json({
      success: false,
      error: "Invalid or missing motor command",
      validCommands: Array.from(VALID_COMMANDS)
    });
  }

  const queued = await queueCommand(
    deviceId,
    motor,
    "AUTO",
    {kind: "auto", preferences: body.preferences}
  );

  if (queued?.denied) return res.status(queued.status).json({success:false,error:queued.error});
    if (!queued) return res.status(409).json({ success: false, error: "STOP is pending" });

  res.json({
    success: true,
    deviceId,
    command: queued.motor,
    commandId: queued.commandId,
    source: queued.source,
    status: "queued",
    createdAt: queued.createdAt
  });
});

app.post(
  "/control",
  requireSupabaseAuth,
  requireDeviceAccess,
  requireDeviceCommandAccess,
  async (req, res) => {
    const body = req.body || {};

    const requestedCommand =
      body.motor ||
      body.command;

    const deviceId =
      typeof body.device_id === "string" && body.device_id.trim()
        ? body.device_id.trim()
        : typeof body.deviceId === "string" && body.deviceId.trim()
          ? body.deviceId.trim()
          : DEVICE_ID;

    const source =
      typeof body.source === "string" &&
      body.source.trim()
        ? body.source.trim().toUpperCase()
        : "MANUAL";

    const motor = normalizeCommand(requestedCommand);

    console.log("POST /control");
    console.log("DEVICE:", deviceId);
    console.log("BODY:", body);

    if (!motor) {
      return res.status(400).json({
        success: false,
        error: "Invalid or missing motor command",
        validCommands: Array.from(VALID_COMMANDS)
      });
    }

    const queued = await queueCommand(
      deviceId,
      motor,
      source,
      {kind: "user", token: req.accessToken, userId: req.user.id}
    );

    if (queued?.denied) return res.status(queued.status).json({success:false,error:queued.error});
    if (!queued) return res.status(409).json({ success: false, error: "STOP is pending" });

    res.json({
      success: true,
      deviceId,
      command: queued.motor,
      commandId: queued.commandId,
      source: queued.source,
      status: "queued",
      createdAt: queued.createdAt
    });
  }
);

// =========================================================
// DEVICE COMMAND COMPATIBILITY ENDPOINT
// Mobile / Dashboard -> Central Command Queue
// =========================================================

app.post(
  "/api/device/:deviceId/command",
  requireSupabaseAuth,
  requireDeviceAccess,
  requireDeviceCommandAccess,
  async (req, res) => {
    const deviceId =
  typeof req.params.deviceId === "string"
    ? req.params.deviceId.trim()
    : "";

if (!deviceId) {
  return res.status(404).json({
    success: false,
    error: "Device not found"
  });
}

    const body = req.body || {};

    const requestedCommand =
      body.motor ||
      body.command;

    const source =
      typeof body.source === "string" &&
      body.source.trim()
        ? body.source.trim().toUpperCase()
        : "MANUAL";

    const motor =
      normalizeCommand(
        requestedCommand
      );

    console.log(
      "POST /api/device/:deviceId/command"
    );

    console.log(
      "DEVICE:",
      req.params.deviceId
    );

    console.log(
      "BODY:",
      body
    );

    if (!motor) {
      return res.status(400).json({
        success: false,
        error:
          "Invalid or missing motor command",
        validCommands:
          Array.from(
            VALID_COMMANDS
          )
      });
    }

const queued =
  await queueCommand(
    deviceId,
    motor,
    source,
    {kind: "user", token: req.accessToken, userId: req.user.id}
  );

    if (queued?.denied) return res.status(queued.status).json({success:false,error:queued.error});
    if (!queued) return res.status(409).json({ success: false, error: "STOP is pending" });

    res.json({
      success: true,
      deviceId,
      command:
        queued.motor,
      commandId:
        queued.commandId,
      source:
        queued.source,
      status:
        "queued",
      createdAt:
        queued.createdAt
    });
  }
);
// =========================================================
// ESP32 POLLS FOR COMMAND
// =========================================================

// Setup uses strict device credentials, never telemetry compatibility bypass.
app.post("/api/device/:deviceId/setup", requireSupabaseAuth, requireDeviceAccess, phoneSetup.open);
app.get("/api/device/:deviceId/setup/:requestId", requireSupabaseAuth, requireDeviceAccess, phoneSetup.status);
app.get("/setup/poll", factoryRegistry.requirePairingAuth, phoneSetup.poll);
app.post("/setup/result", factoryRegistry.requirePairingAuth, phoneSetup.acknowledge);
// Each service RPC authenticates current enrolled credentials under the device
// lock. There is no cached/legacy telemetry bypass on this channel.
if (handoverDelivery) {
  app.post("/handover/poll", handoverDelivery.poll);
  app.post("/handover/ack", handoverDelivery.acknowledge);
}


// Recheck the original actor rather than trusting a caller-supplied source label.
async function checkQueuedAuthority(record, deviceId) {
  const authority=queuedAuthority.get(record);
  const status=await checkActorAuthority(authority, deviceId);
  if(status!==200)return status;
  if (authority?.kind === "auto" && process.env.AUTO_PREFERENCE_BENCH_DEVICE_ID !== undefined && !preferencesAuto) return 409;
  if(preferencesAuto && authority?.kind === "auto") {
    if (!automaticMovementEnabledForDevice(deviceId)) return 409;
    const currentPreferences=await preferencesAuto.check(deviceId,authority.preferences);
    if(currentPreferences.status!==200)return currentPreferences.status;
  }
  if(!operationGates)return status;
  // Missing generations on records from before activation are never upgraded.
  if(!Number.isSafeInteger(authority?.generation)||authority.generation<0)return 409;
  const grant=authority.kind==="auto"
    ? await operationGates.auto({deviceId,expectedGeneration:authority.generation})
    : await operationGates.user({deviceId,token:authority.token,channel:"command",expectedGeneration:authority.generation});
  return grant.status;
}

async function checkActorAuthority(authority, deviceId, roles = ["admin", "viewer"]) {
  if (authority?.kind === "auto") return 200;
  if (authority?.kind !== "user" || !authority.token || !authority.userId) return 403;
  try {
    const signal = AbortSignal.timeout(8000);
    const headers = {Authorization: `Bearer ${authority.token}`,
      apikey: process.env.SUPABASE_ANON_KEY || ""};
    const auth = await fetch(`${SUPABASE_URL}/auth/v1/user`, {headers, signal});
    if (!auth.ok) return [401, 403].includes(auth.status) ? 401 : 503;
    const user = await auth.json();
    if (!user?.id || user.id !== authority.userId) return 401;
    const response = await fetch(`${SUPABASE_URL}/rest/v1/device_users` +
      `?device_id=eq.${encodeURIComponent(deviceId)}` +
      `&user_id=eq.${encodeURIComponent(authority.userId)}&select=device_id,user_id,role`,
      {headers, signal});
    if (!response.ok) return 503;
    const rows = await response.json();
    if (!Array.isArray(rows)) return 503;
    return rows.some(row => row?.device_id === deviceId &&
      row?.user_id === authority.userId && roles.includes(row.role)) ? 200 : 403;
  } catch {
    return 503;
  }
}

app.get("/control", factoryRegistry.requireTelemetryAuth, async (req, res) => {
  const deviceId =
    typeof req.query.device_id === "string" &&
    req.query.device_id.trim()
      ? req.query.device_id.trim()
      : typeof req.query.deviceId === "string" &&
          req.query.deviceId.trim()
        ? req.query.deviceId.trim()
        : DEVICE_ID;

  const state = getDeviceState(deviceId);
  const record = commandsByDevice.get(deviceId);
  if (state.commandPending && state.motor !== "STOP") {
    const access = await checkQueuedAuthority(record, deviceId);
    // Any concurrent replacement or delivery invalidates this poll's snapshot.
    // Leave the new record untouched for the next poll, including queued STOP.
    if (!state.commandPending || commandsByDevice.get(deviceId) !== record ||
        state.commandId !== record?.commandId) {
      return res.json({deviceId, motor: "STOP", status: state.status,
        lastSeen: state.lastSeen, commandId: null, source: null});
    }
    if (access === 503) {
      return res.status(503).json({deviceId, motor: "STOP", commandId: null,
        source: null, error: "Command authorization unavailable"});
    }
    if (access !== 200) {
      queuedAuthority.delete(record);
      record.cancelledAt = Date.now();
      record.cancellationReason = access === 401 ? "authentication_expired" : access === 409 ? "handover_blocked" : "access_revoked";
      state.commandPending = false;
      state.motor = "STOP";
      state.status = "command_cancelled";
      // No delivery timestamp or firmware receipt is invented for cancellation.
      broadcastState(deviceId);
    }
  }

  let motor = "STOP";

  if (state.commandPending) {
    motor = state.motor;
  }

  const response = {
    deviceId,
    motor,
    status: state.status,
    lastSeen: state.lastSeen,

    commandId:
      state.commandPending
        ? state.commandId
        : null,

    source:
      state.commandPending
        ? state.commandSource
        : null
  };

  console.log(
    "GET /control ->",
    deviceId,
    response.motor,
    response.commandId || ""
  );

  // Send the command first.
  res.json(response);

  // -------------------------------------------------------
  // Mark command as delivered after ESP32 retrieved it.
  // -------------------------------------------------------

  if (state.commandPending) {
    const deliveredCommand =
      state.motor;

    const deliveredCommandId =
      state.commandId;

    const deliveredAt =
      Date.now();

    console.log("------------------------------------");
    console.log("COMMAND DELIVERED");
    console.log("Device :", deviceId);
    console.log("Command:", deliveredCommand);
    console.log("Source :", state.commandSource);
    console.log("ID     :", deliveredCommandId);
    console.log("------------------------------------");

    state.commandPending = false;
    state.commandDeliveredAt = deliveredAt;
    state.status = "delivered";

    const stored =
      commandsByDevice.get(deviceId);

    if (
      stored &&
      stored.commandId === deliveredCommandId
    ) {
      stored.deliveredAt = deliveredAt;
      queuedAuthority.delete(stored);

      commandsByDevice.set(
        deviceId,
        stored
      );
    }

    // Do NOT reset state.motor here.
    // ESP32 telemetry remains authoritative
    // for actual motor state after delivery.

    broadcastState(deviceId);
  }
});

// =========================================================
// FIRMWARE COMMAND ACCEPTANCE RESULTS
// Delivery, firmware acceptance and completed movement are separate facts.
// =========================================================

app.post("/command/result", factoryRegistry.requirePairingAuth, (req, res) => {
  const body = req.body || {};
  const deviceId = req.deviceId;
  if (!/^HP-[0-9]{3,6}$/.test(deviceId || "")) {
    return res.status(401).json({success: false, error: "Device authentication required"});
  }
  const command = normalizeCommand(body.command);
  if (typeof body.commandId !== "string" ||
      !/^cmd-[a-z0-9-]{1,75}$/.test(body.commandId) ||
      !command || typeof body.accepted !== "boolean" ||
      typeof body.code !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(body.code) ||
      typeof body.message !== "string" || !body.message.trim() ||
      body.message.length > 240 || /[\x00-\x1F\x7F]/.test(body.message)) {
    return res.status(400).json({success: false, error: "Invalid firmware command result"});
  }

  const state = getDeviceState(deviceId);
  const stored = commandsByDevice.get(deviceId);
  // Never attach another device's or an older command's receipt to this state.
  // A receipt cannot turn a queued command into a delivered one.
  if (!stored || stored.commandId !== body.commandId ||
      state.commandId !== body.commandId || stored.motor !== command ||
      state.commandPending || !Number.isFinite(stored.deliveredAt) ||
      stored.deliveredAt <= 0) {
    return res.status(409).json({success: false, error: "No matching delivered command"});
  }

  const result = {
    commandId: body.commandId,
    command,
    accepted: body.accepted,
    stage: body.accepted ? "accepted" : "rejected",
    code: body.code,
    message: body.message.trim()
  };
  if (stored.result) {
    const same = ["commandId", "command", "accepted", "stage", "code", "message"]
      .every(key => stored.result[key] === result[key]);
    if (!same) {
      return res.status(409).json({success: false, error: "Conflicting firmware command result"});
    }
    return res.json({success: true, duplicate: true, commandId: body.commandId,
      result: stored.result});
  }

  result.receivedAt = Date.now();
  stored.result = result;
  state.commandResult = result;
  // Do not change telemetry-derived motor state, position, calibration or status.
  // An accepted start is never promoted to completed movement by this route.
  broadcastState(deviceId);
  return res.json({success: true, duplicate: false, commandId: body.commandId, result});
});

// =========================================================
// ESP32 STATUS UPDATE
// =========================================================

app.post("/status", factoryRegistry.requireTelemetryAuth, (req, res) => {
  console.log("POST /status HIT");

  const data = req.body || {};

  const deviceId =
    typeof data.device_id === "string" && data.device_id.trim()
      ? data.device_id.trim()
      : typeof data.deviceId === "string" && data.deviceId.trim()
        ? data.deviceId.trim()
        : DEVICE_ID;

  const state = getDeviceState(deviceId);

  console.log("DEVICE:", deviceId);
  console.log("ESP32 STATUS BODY:", JSON.stringify(data));

  state.online = true;
  state.lastSeen = Date.now();

  // Persist only credential-verified telemetry for this exact device.
  // Historical heartbeat storage never controls live connectivity.
  if (
    req.verifiedDeviceCredentials === true &&
    req.deviceId === deviceId
  ) {
    state.verifiedLastSeen = state.lastSeen;

    void heartbeatPersistence.record(
      deviceId,
      state.lastSeen,
      true
    ).catch(() => {});
  }

  // -------------------------------------------------------
  // Only allow ESP32 telemetry to replace motor state
  // when there is no command waiting for delivery.
  // -------------------------------------------------------

    // -------------------------------------------------------
  // Normalize authoritative ESP32 motion telemetry.
  //
  // Current HonorPole firmware reports:
  //   mode:   IDLE / MOVING / HOMING / CALIBRATING / ...
  //   moving: true / false
  //
  // It does NOT report "motor" or "status".
  //
  // Once a queued command has been delivered, fresh ESP32
  // telemetry becomes authoritative for actual motion state.
  // -------------------------------------------------------

  if (!state.commandPending) {
  const espMode =
    data.mode !== undefined
      ? String(data.mode).trim().toUpperCase()
      : data.state !== undefined
        ? String(data.state).trim().toUpperCase()
        : "";

  const hasMovingTelemetry =
    typeof data.moving === "boolean";

  const espMoving =
    hasMovingTelemetry && data.moving === true;

  // Preserve the firmware mode separately for diagnostics.
  if (data.mode !== undefined) {
    state.state = data.mode;
  } else if (data.state !== undefined) {
    state.state = data.state;
  }

  // Explicit firmware error states take priority.
  if (espMode === "ERROR") {
    state.motor = "STOP";
    state.status = "error";
  }

  // Calibration/homing are special operating states.
  else if (espMode === "HOMING") {
    state.status = "homing";
  }

  else if (espMode === "CALIBRATING") {
    state.status = "calibrating";
  }

  // Explicit moving=true is authoritative proof of motion.
  else if (espMoving) {
    state.status = "moving";
  }

  // Explicit moving=false is authoritative proof that
  // physical motion has ended, even if mode is stale.
  else if (
    hasMovingTelemetry &&
    data.moving === false
  ) {
    state.motor = "STOP";
    state.status = "idle";
  }

  // If moving telemetry is absent, use the firmware mode.
  else if (espMode === "MOVING") {
    state.status = "moving";
  }

  else if (espMode === "IDLE") {
    state.motor = "STOP";
    state.status = "idle";
  }
}

console.log("NORMALIZE RESULT", {
  motor: state.motor,
  status: state.status,
  state: state.state
});

  if (data.position !== undefined) {
    state.position = data.position;
  }

  if (data.target !== undefined) {
    state.target = data.target;
  }

  if (data.full !== undefined) {
  state.full = data.full;
}

if (data.half !== undefined) {
  state.half = data.half;
}

// Calculate physical travel percentage from authoritative
// position/full telemetry when the ESP32 does not send percent.
if (data.percent !== undefined) {
  state.percent = data.percent;
} else if (
  Number.isFinite(Number(state.position)) &&
  Number.isFinite(Number(state.full)) &&
  Number(state.full) > 0
) {
  state.percent = Math.max(
    0,
    Math.min(
      100,
      Math.round(
        (Number(state.position) /
          Number(state.full)) *
          100
      )
    )
  );
}

if (typeof data.calibrated === "boolean") {
  state.calibrated = data.calibrated;
}

if (data.firmware !== undefined) {
  state.firmware = data.firmware;
}

if (data.wifi !== undefined) {
  state.wifi = data.wifi;
}

if (data.ip !== undefined) {
  state.ip = data.ip;
}

if (data.rssi !== undefined) {
  state.rssi = data.rssi;
}

if (data.freeMemory !== undefined) {
  state.freeMemory = data.freeMemory;
}

if (data.uptime !== undefined) {
  state.uptime = data.uptime;
}

console.table({
  online: state.online,
  motor: state.motor,
  state: state.state,
  status: state.status,
  position: state.position,
  target: state.target,
  full: state.full,
  half: state.half,
  percent: state.percent,
  firmware: state.firmware,
  wifi: state.wifi,
  ip: state.ip,
  rssi: state.rssi,
  commandPending: state.commandPending
});

  broadcastState(deviceId);

  res.json({
    success: true,
    serverTime: Date.now()
  });
});

// =========================================================
// DASHBOARD STATUS
// =========================================================

app.get("/status", (req, res) => {
  res.json({
    deviceId: DEVICE_ID,

    online: state.online,
status: state.status,
state: state.state,
motor: state.motor,

position: state.position,
target: state.target,
full: state.full,
half: state.half,
percent: state.percent,

firmware: state.firmware,
wifi: state.wifi,
ip: state.ip,
rssi: state.rssi,

lastSeen: state.lastSeen,

command: {
  pending: state.commandPending,
  id: state.commandId,
  source: state.commandSource,
  createdAt: state.commandCreatedAt,
  deliveredAt: state.commandDeliveredAt
}
});
});

// =========================================================
// DEVICE PAIRING CODE REGISTRATION
// Called by the physical HonorPole after it has Internet.
// Requires per-device authentication.
// =========================================================

app.get("/api/device/pairing-protocol", requireDevicePairingAuth, factoryRegistry.pairingProtocol);

app.post(
  "/api/device/pairing-code",
  requireDevicePairingAuth,
  factoryRegistry.reissue
);

// =========================================================
// DEVICE PAIRING / CLAIM
// Claims an unpaired HonorPole for the authenticated user.
// =========================================================

app.post(
  "/api/device/register",
  requireSupabaseAuth,
  (req, res) => factoryRegistry.claim(req, res, legacyDeviceClaim)
);

async function legacyDeviceClaim(req, res) {
    if (!req.user?.id) {
      return res.status(401).json({
        success: false,
        error: "Authentication required"
      });
    }

    if (!SUPABASE_SERVICE_ROLE_KEY) {
      console.error(
        "SUPABASE_SERVICE_ROLE_KEY is not configured"
      );

      return res.status(503).json({
        success: false,
        error: "Device pairing is unavailable"
      });
    }

    const pairingCode =
      typeof req.body?.pairingCode === "string"
        ? req.body.pairingCode.trim().toUpperCase()
        : "";

    const requestedDeviceId =
      typeof req.body?.deviceId === "string" ? req.body.deviceId.trim().toUpperCase() : "";

    if (requestedDeviceId && !/^HP-[0-9]{3,6}$/.test(requestedDeviceId)) {
      return res.status(400).json({ success: false, error: "Invalid device ID" });
    }

    const deviceName =
      typeof req.body?.deviceName === "string"
        ? req.body.deviceName.trim()
        : "";

    if (!pairingCode) {
      return res.status(400).json({
        success: false,
        error: "Pairing code is required"
      });
    }

    const pairingCodeHash =
      hashPairingCode(pairingCode);

    try {
      const deviceUrl =
        `${SUPABASE_URL}/rest/v1/devices` +
        `?pairing_code_hash=eq.${encodeURIComponent(pairingCodeHash)}` +
        (requestedDeviceId ? `&device_id=eq.${encodeURIComponent(requestedDeviceId)}` : "") +
        `&is_active=eq.true` +
        `&select=*` +
        `&limit=1`;

      const deviceResponse = await fetch(
        deviceUrl,
        {
          method: "GET",
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY
          }
        }
      );

      if (!deviceResponse.ok) {
        const details =
          await deviceResponse.text();

        console.error(
          "Pairing device lookup failed:",
          deviceResponse.status,
          details
        );

        return res.status(502).json({
          success: false,
          error: "Unable to verify pairing code"
        });
      }

      const devices =
        await deviceResponse.json();

      const device = devices?.[0];

      if (!device) {
        return res.status(404).json({
          success: false,
          error: "Invalid pairing code"
        });
      }

      if (device.pairing_claimed_at) {
        return res.status(409).json({
          success: false,
          error: "Pairing code has already been used"
        });
      }

      if (
        device.pairing_code_expires_at &&
        new Date(device.pairing_code_expires_at).getTime() <
          Date.now()
      ) {
        return res.status(410).json({
          success: false,
          error: "Pairing code has expired"
        });
      }
      const serviceHeaders = {
  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
  apikey: SUPABASE_SERVICE_ROLE_KEY,
  "Content-Type": "application/json"
};

const membershipResponse = await fetch(
  `${SUPABASE_URL}/rest/v1/device_users`,
  {
    method: "POST",
    headers: {
      ...serviceHeaders,
      Prefer: "resolution=ignore-duplicates,return=representation"
    },
    body: JSON.stringify({
      device_id: device.device_id,
      user_id: req.user.id,
      role: "admin"
    })
  }
);

if (!membershipResponse.ok) {
  const details = await membershipResponse.text();

  console.error(
    "Device membership creation failed:",
    membershipResponse.status,
    details
  );

  return res.status(502).json({
    success: false,
    error: "Unable to assign device"
  });
}

const claimedAt = new Date().toISOString();

const claimResponse = await fetch(
  `${SUPABASE_URL}/rest/v1/devices` +
    `?device_id=eq.${encodeURIComponent(device.device_id)}`,
  {
    method: "PATCH",
    headers: {
      ...serviceHeaders,
      Prefer: "return=representation"
    },
    body: JSON.stringify({
      pairing_claimed_at: claimedAt
    })
  }
);

if (!claimResponse.ok) {
  const details = await claimResponse.text();

  console.error(
    "Pairing claim update failed:",
    claimResponse.status,
    details
  );

  return res.status(502).json({
    success: false,
    error: "Unable to finalize device pairing"
  });
}


      return res.status(200).json({
        success: true,
        verified: true,
        deviceId: device.device_id,
        deviceName:
          deviceName ||
          device.name ||
          "HonorPole"
      });
    } catch (error) {
      console.error(
        "Device pairing verification failed:",
        error instanceof Error
          ? error.message
          : "Unknown error"
      );

      return res.status(500).json({
        success: false,
        error: "Device pairing failed"
      });
    }
}

// =========================================================
// DEVICE DISCOVERY
// Returns every HonorPole assigned to the authenticated user.
// =========================================================

// Owner creates a one-use code. The other person signs in on their own phone
// and redeems it; the board and its factory pairing secret are never reused.
app.post(
  "/api/device/:deviceId/share",
  requireSupabaseAuth,
  requireDeviceAccess,
  async (req, res) => {
    if (req.deviceMembership?.role !== "admin") {
      return res.status(403).json({ success: false, error: "Only a device administrator can share it" });
    }

    const code = crypto.randomBytes(9).toString("hex").toUpperCase().match(/.{6}/g).join("-");
    try {
      const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/honorpole_create_share_r1`, {
        method: "POST",
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Bearer ${req.accessToken}`,
          apikey: process.env.SUPABASE_ANON_KEY || "",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({p_device_id:req.params.deviceId, p_token_hash:hashPairingCode(code)})
      });
      if (!response.ok) {
        let failure;
        try { failure = await response.json(); } catch {}
        const status = {HP400:400, HP401:401, HP403:403, HP409:409}[failure?.code] || 503;
        return res.status(status).json({success:false, error: status === 403
          ? "Current device administrator required" : status === 409
          ? "Device is unavailable for sharing" : "Unable to create share code"});
      }
      const result = await response.json();
      if (result?.deviceId !== req.params.deviceId || typeof result.expiresAt !== "string" ||
          !Number.isFinite(Date.parse(result.expiresAt)))
        return res.status(503).json({success:false, error:"Unable to confirm share code creation"});
      return res.json({deviceId:result.deviceId, code, expiresAt:result.expiresAt});
    } catch (error) {
      console.error("Share creation error:", error);
      return res.status(503).json({ success: false, error: "Unable to create share code" });
    }
  }
);

app.post("/api/device/share/claim", requireSupabaseAuth, async (req, res) => {
  const code = typeof req.body?.code === "string" ? req.body.code.trim().toUpperCase() : "";
  if (!/^[A-F0-9]{6}(?:-[A-F0-9]{6}){2}$/.test(code)) {
    return res.status(400).json({ success: false, error: "Enter a valid share code" });
  }
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/redeem_honorpole_share`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${req.accessToken}`,
        apikey: process.env.SUPABASE_ANON_KEY || "",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ p_token_hash: hashPairingCode(code) })
    });
    if (!response.ok) {
      return res.status(response.status === 400 ? 400 : 503).json({
        success: false,
        error: response.status === 400 ? "Code expired, used, or belongs to your own account" : "Unable to join this HonorPole"
      });
    }
    const deviceId = await response.json();
    return res.json({ success: true, deviceId });
  } catch (error) {
    console.error("Share claim error:", error);
    return res.status(503).json({ success: false, error: "Unable to join this HonorPole" });
  }
});

app.get("/api/devices", requireSupabaseAuth, async (req, res) => {
  if (!req.accessToken || !req.user?.id) {
    return res.status(401).json({
      success: false,
      error: "Authentication required"
    });
  }

  try {
    // -----------------------------------------------------
    // Find all device memberships for this user
    // -----------------------------------------------------

    const membershipUrl =
      `${SUPABASE_URL}/rest/v1/device_users` +
      `?user_id=eq.${encodeURIComponent(req.user.id)}` +
      `&select=device_id,role`;

    const membershipResponse = await fetch(
      membershipUrl,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${req.accessToken}`,
          apikey: process.env.SUPABASE_ANON_KEY || ""
        }
      }
    );

    if (!membershipResponse.ok) {
      console.error(
        "Device membership lookup failed:",
        membershipResponse.status
      );

      return res.status(503).json({
        success: false,
        error: "Unable to load HonorPoles"
      });
    }

    const memberships =
      await membershipResponse.json();

    if (
      !Array.isArray(memberships) ||
      memberships.length === 0
    ) {
      return res.json([]);
    }

    const deviceIds =
      memberships
        .map(item => item.device_id)
        .filter(Boolean);

    if (deviceIds.length === 0) {
      return res.json([]);
    }

    // -----------------------------------------------------
    // Load the actual device records
    // -----------------------------------------------------

    const encodedIds =
      deviceIds
        .map(id => `"${String(id).replace(/"/g, "")}"`)
        .join(",");

    const devicesUrl =
      `${SUPABASE_URL}/rest/v1/devices` +
      `?device_id=in.(${encodeURIComponent(encodedIds)})` +
      `&select=device_id,name,city,state,zip_code,county,timezone,latitude,longitude,country,firmware_version,online,last_seen`;

    const devicesResponse = await fetch(
      devicesUrl,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${req.accessToken}`,
          apikey: process.env.SUPABASE_ANON_KEY || ""
        }
      }
    );

    if (!devicesResponse.ok) {
      console.error(
        "Device list lookup failed:",
        devicesResponse.status
      );

      return res.status(503).json({
        success: false,
        error: "Unable to load HonorPoles"
      });
    }

    const rows =
      await devicesResponse.json();

    const devices =
      Array.isArray(rows)
        ? rows.map(row => ({
            deviceId: row.device_id, role: memberships.find(item => item.device_id === row.device_id)?.role ?? null,
            deviceName:
              row.name || row.device_id,
            firmware:
              row.firmware_version || "--",
            serialNumber:
              row.device_id,
            online:
              row.online === true,
            lastSeen:
              String(row.last_seen || ""),

            city:
              row.city || "",
            state:
              row.state || "",
            zipCode:
              row.zip_code || "",
            county:
              row.county || "",
            timezone:
              row.timezone || "",
            latitude:
              row.latitude ?? null,
            longitude:
              row.longitude ?? null,
            country:
              row.country || "US"
          }))
        : [];

    return res.json(devices);
  }
  catch (error) {
    console.error(
      "Device discovery failed:",
      error instanceof Error
        ? error.message
        : "Unknown error"
    );

    return res.status(503).json({
      success: false,
      error: "Unable to load HonorPoles"
    });
  }
});

// =========================================================
// DEVICE TELEMETRY COMPATIBILITY ENDPOINT
// =========================================================

app.get(
  "/api/device/:deviceId/status",
  requireSupabaseAuth,
  requireDeviceAccess,
  async (req, res) => {
    const deviceId =
  typeof req.params.deviceId === "string"
    ? req.params.deviceId.trim()
    : "";

if (!deviceId) {
  return res.status(404).json({
    error: "Device not found"
  });
}

const state = getDeviceState(deviceId);

    // Historical heartbeat is informational only.
    // Never restore it into state.lastSeen or state.online.
    let historicalHeartbeat = Math.max(
      state.verifiedLastSeen || 0,
      state.cachedHistoricalHeartbeat || 0
    ) || null;

    if (
      !state.verifiedLastSeen &&
      !state.historicalReadPending &&
      (
        state.historicalReadAttempt == null ||
        Date.now() - state.historicalReadAttempt >= 60000
      )
    ) {
      state.historicalReadPending = true;
      state.historicalReadAttempt = Date.now();

      try {
        const storedHeartbeat =
          await heartbeatPersistence.read(deviceId);

        state.cachedHistoricalHeartbeat = Math.max(
          storedHeartbeat || 0,
          state.cachedHistoricalHeartbeat || 0
        ) || null;
      } finally {
        state.historicalReadPending = false;
      }

      historicalHeartbeat = Math.max(
        state.verifiedLastSeen || 0,
        state.cachedHistoricalHeartbeat || 0
      ) || null;
    }

    let movement = "STOPPED";

    const motor =
      String(state.motor || "")
        .toUpperCase();

    const status =
      String(state.status || "")
        .toLowerCase();

    if (status === "moving") {
      if (
        motor === "UP" ||
        motor === "FULL"
      ) {
        movement = "RAISING";
      } else if (
        motor === "DOWN" ||
        motor === "BOTTOM"
      ) {
        movement = "LOWERING";
      }
    }

    res.json({
      online:
        state.online === true,

      firmware:
        state.firmware || "--",

      hardware:
        "ESP32-S3",

      deviceId,
      serialNumber:
        deviceId,

      deviceName:
        "HonorPole",

      // Raw fields preserve the stopped/fresh telemetry interpretation used by web clients.
      position: state.position,
      target: state.target,
      full: state.full,
      half: state.half,
      motor: state.motor,
      status: state.status,
      lastSeen: state.lastSeen,
      verifiedLastSeen: historicalHeartbeat,

      currentPosition:
        state.position || 0,

      targetPosition:
        state.target || 0,

      learnedTopPosition:
        state.full || 0,

      movement,

      moving:
        status === "moving",

      automaticMode:
        true,

      calibrated:
        state.calibrated === true,

      commandStatus:
        state.status || "idle",

      command: {
        pending:
          state.commandPending,

        id:
          state.commandId,

        source:
          state.commandSource,

        createdAt:
          state.commandCreatedAt,

        deliveredAt:
          state.commandDeliveredAt,

        result: state.commandResult || null
      },

      network: {
        wifiConnected:
          state.wifi === true,

        cloudConnected:
          state.online === true,

        websocketConnected:
          false,

        ssid:
          state.ssid || "",

        ipAddress:
          state.ip || "",

        signalStrength:
          state.rssi || 0
      },

      health: {
  batteryVoltage: 0,
  motorCurrent: 0,
  cpuTemperature: 0,
  freeMemory: state.freeMemory || 0,
  uptime: state.uptime || 0,

  lastHeartbeat:
    String(
      state.lastSeen || ""
    )
},

      directives: {
        federal: "",
        state: "",
        source: "",
        updated: ""
      },

      events: []
    });
  }
);

// =========================================================
// START SERVER
// =========================================================

server.listen(
  PORT,
  "0.0.0.0",
  () => {
    console.log(
      `Server + WebSocket running on ${PORT}`
    );

    console.log(
      `HonorPole Device: ${DEVICE_ID}`
    );
  }
);

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { MongoClient } = require("mongodb");

const PORT = Number(process.env.PORT || 3000);
const rootDir = __dirname;
const publicDir = path.join(rootDir, "public");
const dataDir = process.env.DATA_DIR || rootDir;
const dbPath = path.join(dataDir, "db.json");
const MONGODB_URI = process.env.MONGODB_URI || "";
const MONGODB_DB = process.env.MONGODB_DB || "smart_tuition";
const APP_DOC_ID = "main";

const defaultDb = {
  users: [{ username: "admin", password: "admin123", role: "admin" }],
  sessions: {},
  userData: {}
};

let mongoClient = null;
let mongoCollection = null;
let mongoReady = false;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeDb(stored = {}) {
  const db = {
    ...clone(defaultDb),
    ...stored,
    users: stored.users?.length ? stored.users : clone(defaultDb.users),
    sessions: stored.sessions || {},
    userData: stored.userData || {},
    meta: stored.meta || {}
  };

  // Always keep one admin account available.
  let admin = db.users.find(user => user.username === "admin");
  if (!admin) {
    admin = { username: "admin", password: "admin123", role: "admin" };
    db.users.unshift(admin);
  } else {
    admin.role = "admin";
  }

  // One-time repair for old MongoDB/local data where the admin password was changed
  // before permanent storage was fixed. After this flag is saved, later password
  // changes will persist normally and will not be overwritten.
  if (db.meta.adminPasswordRepair20260623 !== true) {
    admin.password = "admin123";
    delete db.sessions.admin;
    db.meta.adminPasswordRepair20260623 = true;
  }

  // One-time migration: preserve old shared records under the admin account.
  if (!stored.userData) {
    db.userData.admin = {
      tuitionName: stored.tuitionName || "🚀 SMART TUITION CENTER",
      students: Array.isArray(stored.students) ? stored.students : [],
      announcements: Array.isArray(stored.announcements) ? stored.announcements : []
    };
    delete db.tuitionName;
    delete db.students;
    delete db.announcements;
  }

  db.users.forEach(user => ensureUserData(db, user.username));
  return db;
}

async function getMongoCollection() {
  if (!MONGODB_URI) return null;
  if (mongoReady && mongoCollection) return mongoCollection;
  mongoClient = new MongoClient(MONGODB_URI);
  await mongoClient.connect();
  mongoCollection = mongoClient.db(MONGODB_DB).collection("app_state");
  mongoReady = true;
  return mongoCollection;
}

async function readDb() {
  const collection = await getMongoCollection();
  if (collection) {
    const doc = await collection.findOne({ _id: APP_DOC_ID });
    if (!doc) {
      let seed = clone(defaultDb);
      if (fs.existsSync(dbPath)) {
        try {
          seed = normalizeDb(JSON.parse(fs.readFileSync(dbPath, "utf8")));
        } catch {}
      }
      await collection.updateOne({ _id: APP_DOC_ID }, { $set: { data: seed, updatedAt: new Date() } }, { upsert: true });
      return seed;
    }
    return normalizeDb(doc.data || {});
  }

  if (!fs.existsSync(dbPath)) await writeDb(clone(defaultDb));
  const stored = JSON.parse(fs.readFileSync(dbPath, "utf8"));
  return normalizeDb(stored);
}

async function writeDb(db) {
  const cleanDb = normalizeDb(db);
  const collection = await getMongoCollection();
  if (collection) {
    await collection.updateOne(
      { _id: APP_DOC_ID },
      { $set: { data: cleanDb, updatedAt: new Date() } },
      { upsert: true }
    );
    return;
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, JSON.stringify(cleanDb, null, 2), "utf8");
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error("Invalid JSON")); }
    });
  });
}

function findSession(db, token) {
  if (!token) return null;
  const username = Object.keys(db.sessions).find(name => db.sessions[name] === token);
  if (!username) return null;
  const user = db.users.find(item => item.username === username);
  return user ? { username: user.username, role: user.role } : null;
}

function requireSession(db, body) {
  const user = findSession(db, body.token);
  if (!user) {
    const err = new Error("Invalid or expired session");
    err.status = 401;
    throw err;
  }
  return user;
}

function requireAdmin(db, body) {
  const user = requireSession(db, body);
  if (user.role !== "admin") {
    const err = new Error("Admin access required");
    err.status = 403;
    throw err;
  }
  return user;
}

function ensureUserData(db, username) {
  if (!db.userData[username]) {
    db.userData[username] = {
      tuitionName: "🚀 SMART TUITION CENTER",
      students: [],
      announcements: []
    };
  }
  return db.userData[username];
}

function requestedDataOwner(db, user, body) {
  const requested = String(body.targetUsername || "").trim();
  if (user.role === "admin" && requested && db.users.some(item => item.username === requested)) return requested;
  return user.username;
}

function publicState(db, username) {
  const data = ensureUserData(db, username);
  return {
    dataOwner: username,
    tuitionName: data.tuitionName,
    students: data.students,
    announcements: data.announcements
  };
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, `http://${req.headers.host}`).pathname);
  const relativePath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(publicDir, relativePath));

  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8"
    }[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": type });
    res.end(content);
  });
}

async function handleApi(req, res) {
  const route = new URL(req.url, `http://${req.headers.host}`).pathname;
  const db = await readDb();
  const body = req.method === "GET" ? {} : await readBody(req);

  if (route === "/api/login" && req.method === "POST") {
    const user = db.users.find(item => item.username === body.username && item.password === body.password);
    if (!user) return sendJson(res, 401, { error: "Wrong username or password" });
    const token = crypto.randomBytes(24).toString("hex");
    db.sessions[user.username] = token;
    ensureUserData(db, user.username);
    await writeDb(db);
    return sendJson(res, 200, { token, user: { username: user.username, role: user.role }, state: publicState(db, user.username) });
  }

  if (route === "/api/logout" && req.method === "POST") {
    const user = findSession(db, body.token);
    if (user && db.sessions[user.username] === body.token) {
      delete db.sessions[user.username];
      await writeDb(db);
    }
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/session" && req.method === "POST") {
    const user = requireSession(db, body);
    const owner = requestedDataOwner(db, user, body);
    return sendJson(res, 200, { user, state: publicState(db, owner) });
  }

  if (route === "/api/state" && req.method === "POST") {
    const user = requireSession(db, body);
    const owner = requestedDataOwner(db, user, body);
    const data = ensureUserData(db, owner);
    data.tuitionName = String(body.tuitionName || data.tuitionName || "🚀 SMART TUITION CENTER");
    data.students = Array.isArray(body.students) ? body.students : data.students;
    data.announcements = Array.isArray(body.announcements) ? body.announcements : data.announcements;
    await writeDb(db);
    return sendJson(res, 200, { ok: true, state: publicState(db, owner) });
  }

  if (route === "/api/users" && req.method === "POST") {
    requireAdmin(db, body);
    return sendJson(res, 200, { users: db.users.map(user => ({ username: user.username, role: user.role, active: Boolean(db.sessions[user.username]) })) });
  }

  if (route === "/api/users/create" && req.method === "POST") {
    requireAdmin(db, body);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const role = body.role === "admin" ? "admin" : "user";
    if (!username || !password) return sendJson(res, 400, { error: "Username and password are required" });
    if (db.users.some(user => user.username === username)) return sendJson(res, 409, { error: "This username already exists" });
    db.users.push({ username, password, role });
    ensureUserData(db, username);
    await writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/users/change-password" && req.method === "POST") {
    const current = requireSession(db, body);
    const user = db.users.find(item => item.username === current.username);
    if (!user || user.password !== body.currentPassword) return sendJson(res, 400, { error: "Current password is wrong" });
    if (!body.newPassword || String(body.newPassword).length < 4) return sendJson(res, 400, { error: "New password must be at least 4 characters" });
    user.password = String(body.newPassword);
    await writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/users/reset" && req.method === "POST") {
    requireAdmin(db, body);
    const user = db.users.find(item => item.username === body.username);
    if (!user) return sendJson(res, 404, { error: "User not found" });
    user.password = String(body.newPassword || "");
    await writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/users/delete" && req.method === "POST") {
    const admin = requireAdmin(db, body);
    if (body.username === admin.username) return sendJson(res, 400, { error: "You cannot delete your own account" });
    db.users = db.users.filter(user => user.username !== body.username);
    delete db.sessions[body.username];
    delete db.userData[body.username];
    await writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/users/force-logout" && req.method === "POST") {
    requireAdmin(db, body);
    delete db.sessions[body.username];
    await writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  sendJson(res, 404, { error: "API route not found" });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
      });
      res.end();
      return;
    }
    if (req.url.startsWith("/api/")) {
      await handleApi(req, res);
      return;
    }
    serveStatic(req, res);
  } catch (error) {
    console.error(error);
    sendJson(res, error.status || 500, { error: error.message || "Server error" });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Smart Tuition Suite server running at http://localhost:${PORT}`);
  if (MONGODB_URI) console.log("MongoDB permanent storage enabled.");
  else console.log("Local db.json storage enabled. Add MONGODB_URI on Render for permanent storage.");
});

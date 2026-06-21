const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3002);
const rootDir = __dirname;
const publicDir = path.join(rootDir, "public");
const dataDir = process.env.DATA_DIR || rootDir;
const dbPath = path.join(dataDir, "db.json");
const subjectKeys = ["english", "hindi", "math", "science", "socialScience", "urdu", "sanskrit"];

const initialStudents = [
  { id: 1, name: "Ayaan Khan", roll: "R-101", className: "Class 6", phone: "+91 98765 43210", color: "#2764d8", attendance: "Present", fee: 3000, paid: 3000, marks: { english: 84, hindi: 81, math: 78, science: 88, socialScience: 82, urdu: 79, sanskrit: 86 } },
  { id: 2, name: "Maya Sharma", roll: "R-102", className: "Class 6", phone: "+91 98765 43211", color: "#188a56", attendance: "Present", fee: 3000, paid: 1800, marks: { english: 92, hindi: 89, math: 87, science: 81, socialScience: 90, urdu: 84, sanskrit: 88 } },
  { id: 3, name: "Rehan Ali", roll: "R-103", className: "Class 7", phone: "+91 98765 43212", color: "#0f7e89", attendance: "Absent", fee: 3500, paid: 0, marks: { english: 72, hindi: 76, math: 69, science: 74, socialScience: 71, urdu: 80, sanskrit: 68 } },
  { id: 4, name: "Sara Malik", roll: "R-104", className: "Class 7", phone: "+91 98765 43213", color: "#b56b12", attendance: "Present", fee: 3500, paid: 3500, marks: { english: 89, hindi: 91, math: 94, science: 90, socialScience: 92, urdu: 87, sanskrit: 93 } },
  { id: 5, name: "Kabir Verma", roll: "R-105", className: "Class 8", phone: "+91 98765 43214", color: "#c53a3a", attendance: "Absent", fee: 4200, paid: 2500, marks: { english: 61, hindi: 64, math: 58, science: 65, socialScience: 67, urdu: 70, sanskrit: 62 } }
];

const defaultDb = {
  users: [{ username: "admin", password: "admin123", role: "admin" }],
  sessions: {},
  userData: {
    admin: {
      students: initialStudents,
      notifications: []
    }
  }
};

function writeDb(db) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), "utf8");
}

function ensureUserData(db, username) {
  if (!db.userData[username]) {
    db.userData[username] = { students: [], notifications: [] };
  }
  return db.userData[username];
}

function normalizeMarks(marks = {}) {
  return Object.fromEntries(subjectKeys.map(key => [key, Number(marks[key] || 0)]));
}

function normalizeStudents(students = []) {
  return students.map(student => ({ ...student, marks: normalizeMarks(student.marks) }));
}

function readDb() {
  if (!fs.existsSync(dbPath)) writeDb(defaultDb);
  const stored = JSON.parse(fs.readFileSync(dbPath, "utf8"));
  const db = {
    users: stored.users?.length ? stored.users : defaultDb.users,
    sessions: stored.sessions || {},
    userData: stored.userData || {}
  };
  let migrated = false;
  db.users.forEach(user => {
    const data = ensureUserData(db, user.username);
    const normalized = normalizeStudents(data.students);
    if (JSON.stringify(normalized) !== JSON.stringify(data.students)) migrated = true;
    data.students = normalized;
  });
  if (migrated) writeDb(db);
  return db;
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
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
      if (raw.length > 2_000_000) reject(new Error("Request too large"));
    });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(new Error("Invalid JSON")); }
    });
  });
}

function findSession(db, token) {
  if (!token) return null;
  const username = Object.keys(db.sessions).find(name => db.sessions[name] === token);
  const account = db.users.find(user => user.username === username);
  return account ? { username: account.username, role: account.role } : null;
}

function requireSession(db, body) {
  const user = findSession(db, body.token);
  if (!user) {
    const error = new Error("Invalid or expired session");
    error.status = 401;
    throw error;
  }
  return user;
}

function requireAdmin(db, body) {
  const user = requireSession(db, body);
  if (user.role !== "admin") {
    const error = new Error("Admin access required");
    error.status = 403;
    throw error;
  }
  return user;
}

function dataOwner(db, user, body) {
  const requested = String(body.targetUsername || "").trim();
  if (user.role === "admin" && requested && db.users.some(item => item.username === requested)) {
    return requested;
  }
  return user.username;
}

function publicState(db, username) {
  const data = ensureUserData(db, username);
  return {
    dataOwner: username,
    students: data.students || [],
    notifications: data.notifications || []
  };
}

function serveStatic(req, res) {
  const pathname = decodeURIComponent(new URL(req.url, `http://${req.headers.host}`).pathname);
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(publicDir, relative));
  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(404);
      return res.end("Not found");
    }
    const extension = path.extname(filePath).toLowerCase();
    const types = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css" };
    res.writeHead(200, { "Content-Type": types[extension] || "application/octet-stream" });
    res.end(content);
  });
}

async function handleApi(req, res) {
  const route = new URL(req.url, `http://${req.headers.host}`).pathname;
  const body = await readBody(req);
  const db = readDb();

  if (route === "/api/login") {
    const account = db.users.find(user => user.username === body.username && user.password === body.password);
    if (!account) return sendJson(res, 401, { error: "Wrong username or password" });
    const token = crypto.randomBytes(24).toString("hex");
    db.sessions[account.username] = token;
    ensureUserData(db, account.username);
    writeDb(db);
    return sendJson(res, 200, {
      token,
      user: { username: account.username, role: account.role },
      state: publicState(db, account.username)
    });
  }

  if (route === "/api/logout") {
    const user = findSession(db, body.token);
    if (user) delete db.sessions[user.username];
    writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/session") {
    const user = requireSession(db, body);
    return sendJson(res, 200, { user, state: publicState(db, dataOwner(db, user, body)) });
  }

  if (route === "/api/state") {
    const user = requireSession(db, body);
    const owner = dataOwner(db, user, body);
    const data = ensureUserData(db, owner);
    data.students = Array.isArray(body.students) ? normalizeStudents(body.students) : data.students;
    data.notifications = Array.isArray(body.notifications) ? body.notifications : data.notifications;
    writeDb(db);
    return sendJson(res, 200, { ok: true, state: publicState(db, owner) });
  }

  if (route === "/api/users") {
    requireAdmin(db, body);
    return sendJson(res, 200, {
      users: db.users.map(user => ({
        username: user.username,
        role: user.role,
        active: Boolean(db.sessions[user.username])
      }))
    });
  }

  if (route === "/api/users/create") {
    requireAdmin(db, body);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const role = body.role === "admin" ? "admin" : "user";
    if (!username || password.length < 4) return sendJson(res, 400, { error: "Username and password of at least 4 characters are required" });
    if (db.users.some(user => user.username === username)) return sendJson(res, 409, { error: "Username already exists" });
    db.users.push({ username, password, role });
    ensureUserData(db, username);
    writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/users/change-password") {
    const current = requireSession(db, body);
    const account = db.users.find(user => user.username === current.username);
    if (account.password !== body.currentPassword) return sendJson(res, 400, { error: "Current password is wrong" });
    if (String(body.newPassword || "").length < 4) return sendJson(res, 400, { error: "New password must be at least 4 characters" });
    account.password = String(body.newPassword);
    writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/users/reset") {
    requireAdmin(db, body);
    const account = db.users.find(user => user.username === body.username);
    if (!account) return sendJson(res, 404, { error: "User not found" });
    if (String(body.newPassword || "").length < 4) return sendJson(res, 400, { error: "Password must be at least 4 characters" });
    account.password = String(body.newPassword);
    writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/users/delete") {
    const admin = requireAdmin(db, body);
    if (body.username === admin.username) return sendJson(res, 400, { error: "You cannot delete your own account" });
    db.users = db.users.filter(user => user.username !== body.username);
    delete db.sessions[body.username];
    delete db.userData[body.username];
    writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (route === "/api/users/force-logout") {
    requireAdmin(db, body);
    delete db.sessions[body.username];
    writeDb(db);
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: "API route not found" });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
      });
      return res.end();
    }
    if (req.url.startsWith("/api/") && req.method === "POST") return await handleApi(req, res);
    serveStatic(req, res);
  } catch (error) {
    sendJson(res, error.status || 500, { error: error.message || "Server error" });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Smart School Portal running at http://localhost:${PORT}`);
});

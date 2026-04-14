const express = require("express");
const path = require("path");
const exphbs = require("express-handlebars");
const cookieParser = require("cookie-parser");
const crypto = require("crypto");
const multer = require("multer");
const fs = require("fs");

const persistence = require("./persistence");
const emailSystem = require("./emailSystem");

const app = express();

persistence.connect();

app.engine("handlebars", exphbs.engine());
app.set("view engine", "handlebars");

app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));

// ---------------- FILE UPLOAD CONFIG ----------------
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, "uploads/");
  },
  filename: function (req, file, cb) {
    cb(null, req.params.id + "-" + Date.now() + ".pdf");
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    if (file.mimetype !== "application/pdf") {
      return cb(new Error("Only PDF allowed"));
    }
    cb(null, true);
  }
});

// ---------------- AUTH MIDDLEWARE ----------------
async function authMiddleware(req, res, next) {
  let key = req.cookies.session;

  if (!key) return res.redirect("/login");

  let session = await persistence.getSession(key);

  if (!session) return res.redirect("/login");

  if (new Date(session.expiry) < new Date()) {
    await persistence.deleteSession(key);
    return res.redirect("/login");
  }

  let newExpiry = new Date(Date.now() + 1000 * 60 * 5);
  await persistence.updateSessionExpiry(key, newExpiry);

  next();
}

// ---------------- LOG MIDDLEWARE ----------------
async function logMiddleware(req, res, next) {
  let key = req.cookies.session;
  let username = "unknown";

  if (key) {
    let session = await persistence.getSession(key);
    if (session) username = session.data.username;
  }

  await persistence.addLog({
    timestamp: new Date(),
    username,
    url: req.originalUrl,
    method: req.method
  });

  next();
}

// ---------------- LOGIN ----------------
app.get("/login", (req, res) => {
  res.render("login");
});

app.post("/login", async (req, res) => {
  let user = await persistence.getUser(req.body.username);

  if (!user) return res.redirect("/login");

  if (user.locked) {
    return res.send("Account is locked.");
  }

  let hashed = crypto.createHash("sha256")
    .update(req.body.password)
    .digest("hex");

  // ❌ wrong password
  if (hashed !== user.password) {

    await persistence.incrementFailedAttempts(user.user);
    user = await persistence.getUser(user.user);

    if (user.failedAttempts === 3) {
      emailSystem.sendEmail(
        user.user,
        "Suspicious Activity",
        "Multiple failed login attempts detected."
      );
    }

    if (user.failedAttempts >= 10) {
      await persistence.lockAccount(user.user);
      return res.send("Account locked.");
    }

    return res.redirect("/login");
  }

  // ✅ correct password
  await persistence.resetFailedAttempts(user.user);

  // ---------------- 2FA ----------------
  let code = Math.floor(100000 + Math.random() * 900000);

  await persistence.startSession({
    key: "2fa_" + crypto.randomUUID(),
    expiry: new Date(Date.now() + 1000 * 60 * 3),
    data: { username: user.user, code }
  });

  emailSystem.sendEmail(
    user.user,
    "2FA Code",
    "Your code is: " + code
  );

  res.redirect("/2fa");
});

// ---------------- 2FA ----------------
app.get("/2fa", (req, res) => {
  res.render("2fa");
});

app.post("/2fa", async (req, res) => {
  let sessions = await persistence.getAllSessions();

  let session = sessions.find(s => s.key.startsWith("2fa_"));

  if (!session) return res.redirect("/login");

  if (new Date(session.expiry) < new Date()) {
    await persistence.deleteSession(session.key);
    return res.redirect("/login");
  }

  if (req.body.code != session.data.code) {
    return res.redirect("/2fa");
  }

  let key = crypto.randomUUID();

  await persistence.startSession({
    key,
    expiry: new Date(Date.now() + 1000 * 60 * 5),
    data: { username: session.data.username }
  });

  res.cookie("session", key, { maxAge: 1000 * 60 * 5 });

  await persistence.deleteSession(session.key);

  res.redirect("/");
});

// ---------------- LOGOUT ----------------
app.get("/logout", async (req, res) => {
  let key = req.cookies.session;
  if (key) await persistence.deleteSession(key);

  res.clearCookie("session");
  res.redirect("/login");
});

// ---------------- FILE UPLOAD ----------------

app.post("/upload/:id", authMiddleware, (req, res) => {

  const empId = req.params.id;

  // 🔍 check BEFORE upload (IMPORTANT FIX)
  const existingFiles = fs.readdirSync("uploads/")
    .filter(f => f.startsWith(empId));

  if (existingFiles.length >= 5) {
    return res.send("Max 5 files allowed");
  }

  // now handle upload
  upload.single("document")(req, res, function (err) {

    // ❌ multer errors
    if (err) {
      return res.send("Only PDF files under 2MB are allowed.");
    }

    if (!req.file) {
      return res.send("No file uploaded.");
    }

    res.redirect("/employee/" + empId);
  });

});

// ---------------- FILE ACCESS ----------------
app.get("/file/:filename", authMiddleware, (req, res) => {
  const filePath = path.join(__dirname, "uploads", req.params.filename);
  res.sendFile(filePath);
});

// ---------------- PROTECTED ROUTES ----------------
app.get("/", authMiddleware, logMiddleware, async (req, res) => {
  let employees = await persistence.getAllEmployees();
  res.render("landing", { employees });
});

app.get("/employee/:id", authMiddleware, logMiddleware, async (req, res) => {
  let employee = await persistence.getEmployeeById(req.params.id);
  let shifts = await persistence.getShiftsForEmployee(req.params.id);

  const files = fs.readdirSync("uploads/")
    .filter(f => f.startsWith(req.params.id));

  res.render("employeeDetails", { employee, shifts, files });
});

app.get("/addEmployee", authMiddleware, logMiddleware, (req, res) => {
  res.render("addEmployee");
});

app.post("/addEmployee", authMiddleware, logMiddleware, async (req, res) => {
  await persistence.addEmployee(req.body.name, req.body.phone);
  res.redirect("/");
});

app.get("/editEmployee/:id", authMiddleware, logMiddleware, async (req, res) => {
  let employee = await persistence.getEmployeeById(req.params.id);
  res.render("editEmployee", { employee });
});

app.post("/editEmployee/:id", authMiddleware, logMiddleware, async (req, res) => {
  await persistence.updateEmployee(
    req.params.id,
    req.body.name,
    req.body.phone
  );
  res.redirect("/");
});

app.get("/shifts", authMiddleware, logMiddleware, async (req, res) => {
  let shifts = await persistence.getAllShifts();
  let employees = await persistence.getAllEmployees();
  res.render("shifts", { shifts, employees });
});

app.get("/addShift", authMiddleware, logMiddleware, (req, res) => {
  res.render("addShift");
});

app.post("/addShift", authMiddleware, logMiddleware, async (req, res) => {
  await persistence.addShift(
    req.body.date,
    req.body.startTime,
    req.body.endTime
  );
  res.redirect("/shifts");
});

app.post("/assign", authMiddleware, logMiddleware, async (req, res) => {
  await persistence.assignEmployee(req.body.empId, req.body.shiftId);
  res.redirect("/shifts");
});

// ---------------- START ----------------
app.listen(3000, () => {
  console.log("Server running on http://localhost:3000");
});
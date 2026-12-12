const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const AdmZip = require("adm-zip");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const JOBS_DIR = path.join(ROOT, "jobs");
const UPLOADS_DIR = path.join(ROOT, "uploads");
const MAX_BYTES = 100 * 1024 * 1024;

fs.mkdirSync(JOBS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const upload = multer({
  dest: UPLOADS_DIR,
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (path.extname(file.originalname).toLowerCase() !== ".zip") {
      return cb(new Error("Разрешены только ZIP-файлы."));
    }
    cb(null, true);
  }
});

const jobs = new Map();

function addLog(job, line) {
  job.log += line;
  if (job.log.length > 200000) job.log = job.log.slice(-200000);
}

function safeExtract(zipPath, destination) {
  const zip = new AdmZip(zipPath);
  const base = path.resolve(destination) + path.sep;
  for (const entry of zip.getEntries()) {
    const target = path.resolve(destination, entry.entryName);
    if (target !== path.resolve(destination) && !target.startsWith(base)) {
      throw new Error("ZIP содержит небезопасный путь: " + entry.entryName);
    }
  }
  zip.extractAllTo(destination, true);
}

function findBuildRoot(dir) {
  const candidates = [];
  function walk(current, depth) {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    const names = entries.map(e => e.name);
    if (names.includes("build.gradle") || names.includes("build.gradle.kts")) {
      candidates.push(current);
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && ![".git", ".gradle", "build", "node_modules"].includes(e.name)) {
        walk(path.join(current, e.name), depth + 1);
      }
    }
  }
  walk(dir, 0);
  return candidates[0] || null;
}

function gradleCommand(projectDir) {
  if (process.platform === "win32") {
    const wrapper = path.join(projectDir, "gradlew.bat");
    // Run the batch file by name from its working directory. Avoid embedding
    // a Unicode/space-containing full path inside cmd.exe command text.
    return fs.existsSync(wrapper)
      ? { cmd: "cmd.exe", args: ["/d", "/c", "gradlew.bat build --no-daemon"] }
      : { cmd: "gradle", args: ["build", "--no-daemon"] };
  }
  const wrapper = path.join(projectDir, "gradlew");
  if (fs.existsSync(wrapper)) {
    try { fs.chmodSync(wrapper, 0o755); } catch {}
    return { cmd: wrapper, args: ["build", "--no-daemon"] };
  }
  return { cmd: "gradle", args: ["build", "--no-daemon"] };
}

function findJar(projectDir) {
  const found = [];
  function walk(dir, depth) {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith(".jar") &&
        !/sources|javadoc|dev|shadowed/i.test(e.name) && full.includes(`${path.sep}build${path.sep}`)) {
        found.push(full);
      }
    }
  }
  walk(projectDir, 0);
  found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return found[0] || null;
}

async function runBuild(job, zipPath) {
  const jobDir = path.join(JOBS_DIR, job.id);
  const sourceDir = path.join(jobDir, "project");
  fs.mkdirSync(sourceDir, { recursive: true });
  job.status = "Extracting";
  addLog(job, "Распаковываю ZIP средствами Node.js…\n");
  try {
    safeExtract(zipPath, sourceDir);
    addLog(job, "ZIP успешно распакован.\n");
  } catch (e) {
    job.status = "Failed";
    addLog(job, "Ошибка распаковки: " + e.message + "\n");
    try { fs.unlinkSync(zipPath); } catch {}
    return;
  }
  try { fs.unlinkSync(zipPath); } catch {}

  const buildRoot = findBuildRoot(sourceDir);
  if (!buildRoot) {
    job.status = "Failed";
    addLog(job, "Не найден build.gradle или build.gradle.kts (проверены вложенные папки до 4 уровней).\n");
    return;
  }
  job.status = "Building";
  addLog(job, `Проект найден: ${buildRoot}\nЗапускаю Gradle build --no-daemon…\n`);
  const g = gradleCommand(buildRoot);
  const child = spawn(g.cmd, g.args, {
    cwd: buildRoot,
    shell: process.platform === "win32",
    env: { ...process.env, CI: "true", JAVA_TOOL_OPTIONS: (process.env.JAVA_TOOL_OPTIONS || "") + " -Dfile.encoding=UTF-8" }
  });
  child.stdout.on("data", chunk => addLog(job, chunk.toString()));
  child.stderr.on("data", chunk => addLog(job, chunk.toString()));
  child.on("error", err => {
    job.status = "Failed";
    addLog(job, `Не удалось запустить Gradle: ${err.message}\nУстанови Java JDK и добавь gradlew/gradlew.bat в ZIP либо установи Gradle.\n`);
  });
  child.on("close", code => {
    if (job.status === "Failed") return;
    if (code !== 0) {
      job.status = "Failed";
      addLog(job, `\nGradle завершился с кодом ${code}.\n`);
      return;
    }
    const jar = findJar(buildRoot);
    if (!jar) {
      job.status = "Failed";
      addLog(job, "\nСборка прошла, но JAR в папках build не найден.\n");
      return;
    }
    job.jarPath = jar;
    job.jarName = path.basename(jar);
    job.status = "Success";
    addLog(job, `\nГотово! Найден JAR: ${job.jarName}\n`);
  });
}

app.get("/", (_req, res) => res.sendFile(path.join(ROOT, "index.html")));

app.post("/api/build", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "ZIP-файл не получен." });
  const id = crypto.randomUUID();
  const job = { id, status: "Queued", log: "", jarPath: null, jarName: null };
  jobs.set(id, job);
  res.json({ id });
  runBuild(job, req.file.path).catch(err => {
    job.status = "Failed";
    addLog(job, "\nВнутренняя ошибка сервера: " + err.message + "\n");
  });
});

app.get("/api/job/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Задача не найдена." });
  res.json({ id: job.id, status: job.status, log: job.log, jarName: job.jarName });
});

app.get("/api/job/:id/download", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== "Success" || !job.jarPath || !fs.existsSync(job.jarPath)) {
    return res.status(404).json({ error: "JAR ещё не готов или задача не найдена." });
  }
  res.download(job.jarPath, job.jarName);
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: "ZIP больше 100 МБ." });
  }
  res.status(400).json({ error: err.message || "Ошибка запроса." });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Minecraft Mod Builder запущен: http://localhost:${PORT}`);
  console.log("Cloud mode: server listens on 0.0.0.0");
});

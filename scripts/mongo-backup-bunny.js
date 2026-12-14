#!/usr/bin/env node
/**
 * Copia completa de MongoDB a una Storage Zone PRIVADA de Bunny.
 *
 *   npm run backup:mongo      (Heroku Scheduler, una vez al día)
 *
 * Variables:
 *   DB_URL, DB_NAME             las mismas del servidor
 *   BACKUP_BUNNY_ZONE           zona solo para backups, SIN Pull Zone
 *   BACKUP_BUNNY_PASSWORD       contraseña de esa zona (no la de solo lectura)
 *   BACKUP_BUNNY_HOSTNAME       por defecto storage.bunnycdn.com
 *   BACKUP_RETENTION_DAYS       por defecto 30
 *
 * El archivo es un .tar.gz con la misma estructura que deja mongodump
 * (<base>/<colección>.bson y .metadata.json), así que no hace falta instalar
 * mongodump en Heroku y se restaura con mongorestore o con
 * scripts/mongo-restore.js.
 *
 * Si algo falla termina con código 1 y no borra ninguna copia anterior.
 */
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { once } = require("events");
const axios = require("axios");
const { MongoClient, BSON } = require("mongodb");

// En local toma .env.local; en Heroku no existe y se usan las Config Vars.
require("@next/env").loadEnvConfig(path.resolve(__dirname, ".."), false, {
  info() {},
  error: console.error,
});

const PREFIX = "cbm-mongo-backup-";
const NAME_RE = /^cbm-mongo-backup-(\d{4})-(\d{2})-(\d{2})-\d{6}\.tar\.gz$/;
// Aunque estén vencidas, nunca se baja de estas copias.
const MIN_KEEP = 7;
const DAY = 24 * 60 * 60 * 1000;

const clean = (name) => String(process.env[name] || "").replace(/\s+/g, "");
const log = (msg) => console.log(`[backup] ${msg}`);

function readConfig() {
  const cfg = {
    dbUrl: String(process.env.DB_URL || "").trim(),
    dbName: String(process.env.DB_NAME || "").trim(),
    zone: clean("BACKUP_BUNNY_ZONE").replace(/^\/+|\/+$/g, ""),
    password: clean("BACKUP_BUNNY_PASSWORD"),
    host: (clean("BACKUP_BUNNY_HOSTNAME") || "storage.bunnycdn.com")
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, ""),
    retentionDays: Number(clean("BACKUP_RETENTION_DAYS") || 30),
  };

  const missing = [
    ["DB_URL", cfg.dbUrl],
    ["DB_NAME", cfg.dbName],
    ["BACKUP_BUNNY_ZONE", cfg.zone],
    ["BACKUP_BUNNY_PASSWORD", cfg.password],
  ].filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) throw new Error(`Faltan variables: ${missing.join(", ")}`);

  // La zona de imágenes es pública en internet: ahí no puede ir la base.
  if (cfg.zone === clean("BUNNY_STORAGE_ZONE_NAME")) {
    throw new Error("BACKUP_BUNNY_ZONE es la zona pública de imágenes; usa una zona aparte sin Pull Zone");
  }
  if (!Number.isFinite(cfg.retentionDays) || cfg.retentionDays < 1) {
    throw new Error("BACKUP_RETENTION_DAYS debe ser un número de días mayor que 0");
  }
  return cfg;
}

async function dumpCollection(db, info, dir) {
  const { name } = info;
  const collection = db.collection(name);
  const isView = info.type === "view";
  const file = path.join(dir, encodeURIComponent(name));

  const indexes = isView ? [] : await collection.listIndexes().toArray();
  fs.writeFileSync(
    `${file}.metadata.json`,
    BSON.EJSON.stringify(
      { options: info.options || {}, indexes, collectionName: name, type: info.type || "collection" },
      { relaxed: false }
    )
  );
  if (isView) return 0;

  // raw: los bytes BSON tal como están en la base, sin convertir tipos.
  const out = fs.createWriteStream(`${file}.bson`);
  let failure = null;
  out.on("error", (e) => { failure = e; });
  let count = 0;
  for await (const doc of collection.find({}, { raw: true })) {
    if (failure) throw failure;
    if (!out.write(doc)) await once(out, "drain");
    count++;
  }
  out.end();
  await once(out, "close");
  if (failure) throw failure;
  return count;
}

async function dumpDatabase(cfg, root) {
  const client = new MongoClient(cfg.dbUrl, { serverSelectionTimeoutMS: 30000 });
  await client.connect();
  try {
    const db = client.db(cfg.dbName);
    const collections = (await db.listCollections().toArray())
      .filter((c) => !c.name.startsWith("system."))
      .sort((a, b) => a.name.localeCompare(b.name));

    const dir = path.join(root, cfg.dbName);
    fs.mkdirSync(dir);

    let total = 0;
    for (const info of collections) {
      const count = await dumpCollection(db, info, dir);
      log(`  ${info.name}: ${count} documentos`);
      total += count;
    }
    // Con DB_NAME mal escrito Mongo responde vacío, sin error.
    if (!total) throw new Error(`La base "${cfg.dbName}" está vacía; revisa DB_NAME`);
    log(`${collections.length} colecciones, ${total} documentos`);
  } finally {
    await client.close();
  }
}

function compress(root, dbName, fileName) {
  // Rutas relativas: GNU tar toma "C:\..." como un host remoto.
  for (const args of [["-czf", fileName, dbName], ["-tzf", fileName]]) {
    const r = spawnSync("tar", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (r.error || r.status !== 0) {
      throw new Error(`tar falló: ${r.error ? r.error.message : r.stderr}`);
    }
  }
}

async function sha256(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex").toUpperCase();
}

function bunny(cfg) {
  const base = `https://${cfg.host}/${cfg.zone}/backups/`;
  const request = async (what, options) => {
    try {
      return await axios({
        ...options,
        headers: { AccessKey: cfg.password, ...options.headers },
        maxBodyLength: Infinity,
        maxRedirects: 0,
      });
    } catch (e) {
      const status = e.response && e.response.status;
      const hint = status === 401
        ? " (contraseña o región incorrecta, o es la contraseña de solo lectura)"
        : "";
      throw new Error(`Bunny, ${what}: ${status || e.message}${hint}`);
    }
  };
  return {
    list: async () => {
      const { data } = await request("listar", {
        method: "GET", url: base, headers: { Accept: "application/json" }, timeout: 60000,
      });
      if (!Array.isArray(data)) throw new Error("Bunny, listar: respuesta inesperada");
      return data.filter((f) => !f.IsDirectory);
    },
    upload: (name, file, size, checksum) => request("subir", {
      method: "PUT",
      url: base + name,
      data: fs.createReadStream(file),
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": size,
        Checksum: checksum, // Bunny rechaza el archivo si no coincide
      },
      timeout: 30 * 60 * 1000,
    }),
    remove: (name) => request("borrar", { method: "DELETE", url: base + name, timeout: 60000 }),
  };
}

function expiredBackups(files, retentionDays, now = Date.now()) {
  return files
    .map((f) => f.ObjectName)
    .filter((name) => NAME_RE.test(name))
    .sort()
    .reverse()
    .slice(MIN_KEEP)
    .filter((name) => {
      const [, y, m, d] = name.match(NAME_RE);
      return now - Date.UTC(+y, +m - 1, +d) > retentionDays * DAY;
    });
}

async function main() {
  const cfg = readConfig();
  const storage = bunny(cfg);
  const stamp = new Date().toISOString().slice(0, 19).replace("T", "-").replace(/:/g, "");
  const fileName = `${PREFIX}${stamp}.tar.gz`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cbm-backup-"));

  try {
    log(`Copiando la base "${cfg.dbName}"...`);
    await dumpDatabase(cfg, root);
    compress(root, cfg.dbName, fileName);

    const file = path.join(root, fileName);
    const { size } = fs.statSync(file);
    log(`Subiendo ${fileName} (${(size / 1024 / 1024).toFixed(2)} MB) a ${cfg.zone}/backups...`);
    await storage.upload(fileName, file, size, await sha256(file));

    const files = await storage.list();
    const saved = files.find((f) => f.ObjectName === fileName);
    if (!saved || saved.Length !== size) {
      throw new Error("El archivo no aparece completo en Bunny; no se borra ninguna copia anterior");
    }
    log("Copia verificada en Bunny");

    for (const name of expiredBackups(files, cfg.retentionDays)) {
      try {
        await storage.remove(name);
        log(`Copia antigua eliminada: ${name}`);
      } catch (e) {
        // La copia de hoy ya está a salvo; se reintenta mañana.
        console.error(`[backup] AVISO: ${e.message}`);
      }
    }
    log("COMPLETADO");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (e) => {
      console.error(`[backup] ERROR: ${e.message}`);
      process.exit(1);
    }
  );
}

module.exports = { expiredBackups };

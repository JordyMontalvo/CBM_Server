#!/usr/bin/env node
/**
 * Restaura una copia de mongo-backup-bunny.js en una base NUEVA.
 *
 *   RESTORE_DB_URL="mongodb://..." node scripts/mongo-restore.js copia.tar.gz nombre_base_nueva
 *
 * No sobrescribe: si la base de destino ya tiene colecciones, se detiene.
 * Para poner en uso la base restaurada se cambia DB_NAME en el servidor.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { MongoClient, BSON } = require("mongodb");

const BATCH_DOCS = 500;

// Un .bson son documentos seguidos; cada uno empieza con su tamaño (int32 LE).
async function* readDocs(file) {
  let rest = Buffer.alloc(0);
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let offset = 0;
    while (rest.length - offset >= 4) {
      const size = rest.readInt32LE(offset);
      if (size < 5) throw new Error(`${path.basename(file)} está dañado`);
      if (rest.length - offset < size) break;
      // promoteValues: false conserva los tipos numéricos originales.
      yield BSON.deserialize(rest.subarray(offset, offset + size), {
        promoteValues: false, promoteBuffers: false, bsonRegExp: true,
      });
      offset += size;
    }
    rest = rest.subarray(offset);
  }
  if (rest.length) throw new Error(`${path.basename(file)} está incompleto`);
}

async function main() {
  const [archive, target] = process.argv.slice(2);
  const url = process.env.RESTORE_DB_URL;
  if (!archive || !target || !url) {
    throw new Error('Uso: RESTORE_DB_URL="mongodb://..." node scripts/mongo-restore.js copia.tar.gz base_nueva');
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cbm-restore-"));
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 30000 });
  try {
    fs.copyFileSync(archive, path.join(root, "copia.tar.gz"));
    const r = spawnSync("tar", ["-xzf", "copia.tar.gz"], { cwd: root, encoding: "utf8" });
    if (r.error || r.status !== 0) throw new Error(`No se pudo abrir la copia: ${r.error ? r.error.message : r.stderr}`);

    const source = fs.readdirSync(root, { withFileTypes: true }).find((e) => e.isDirectory());
    if (!source) throw new Error("La copia no contiene ninguna base");
    const dir = path.join(root, source.name);

    await client.connect();
    const db = client.db(target);
    if ((await db.listCollections().toArray()).length) {
      throw new Error(`La base "${target}" ya tiene datos; usa un nombre nuevo`);
    }

    const metas = fs.readdirSync(dir)
      .filter((f) => f.endsWith(".metadata.json"))
      .map((f) => ({
        file: path.join(dir, f.replace(/\.metadata\.json$/, ".bson")),
        ...BSON.EJSON.parse(fs.readFileSync(path.join(dir, f), "utf8")),
      }))
      .sort((a, b) => (a.type === "view") - (b.type === "view"));

    for (const meta of metas) {
      const collection = await db.createCollection(meta.collectionName, meta.options);
      if (meta.type === "view") continue;

      let batch = [];
      let count = 0;
      const flush = async () => {
        if (!batch.length) return;
        // Se guarda tal cual estaba, aunque no cumpla un validador posterior.
        await collection.insertMany(batch, { bypassDocumentValidation: true });
        count += batch.length;
        batch = [];
      };
      for await (const doc of readDocs(meta.file)) {
        batch.push(doc);
        if (batch.length >= BATCH_DOCS) await flush();
      }
      await flush();

      const indexes = meta.indexes
        .filter((i) => i.name !== "_id_")
        .map(({ v, ns, ...index }) => index);
      if (indexes.length) await collection.createIndexes(indexes);
      console.log(`[restore] ${meta.collectionName}: ${count} documentos, ${indexes.length} índices`);
    }
    console.log(`[restore] COMPLETADO en la base "${target}"`);
  } finally {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`[restore] ERROR: ${e.message}`);
  process.exit(1);
});

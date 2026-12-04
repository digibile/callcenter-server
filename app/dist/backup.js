// Consistent online backup of the SQLite database (works while the app is running).
//   node src/backup.ts <database file> <output file>
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
const [src, out] = process.argv.slice(2);
if (!src || !out) {
    console.error("usage: node src/backup.ts <database> <output>");
    process.exit(2);
}
if (!existsSync(src)) {
    console.error(`database not found: ${src}`);
    process.exit(1);
}
if (existsSync(out)) {
    console.error(`refusing to overwrite ${out}`);
    process.exit(1);
}
const db = new DatabaseSync(src, { readOnly: true });
db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
db.close();
console.log(`backup written: ${out}`);

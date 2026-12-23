import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryServer } from 'mongodb-memory-server';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(here, '.tmp');
const uriFile = path.join(tmpDir, 'mongo-uri');

export default async function setup() {
  fs.mkdirSync(tmpDir, { recursive: true });

  let uri = process.env.MONGO_URI_TEST;
  let mongo = null;

  if (!uri) {
    mongo = await MongoMemoryServer.create({
      instance: { dbName: 'quiz_arena_test' },
    });
    uri = mongo.getUri();
  }

  fs.writeFileSync(uriFile, uri, 'utf8');

  return async () => {
    if (mongo) await mongo.stop();
    fs.rmSync(uriFile, { force: true });
  };
}

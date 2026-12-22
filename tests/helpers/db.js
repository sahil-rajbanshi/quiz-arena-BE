import mongoose from 'mongoose';

import '../../src/models/user.js';
import '../../src/models/session.js';
import '../../src/models/quiz.js';
import '../../src/models/room.js';
import '../../src/models/answer.js';
import '../../src/models/message.js';

import { clearEngines } from '../../src/game/registry.js';
import { clearRoomExpiryTimers } from '../../src/game/roomExpiry.js';
import { clearHostGraceTimers } from '../../src/sockets/roomHandlers.js';

export async function connectTestDB() {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGO_URI, { dbName: 'quiz_arena_test' });
  }

  await Promise.all(mongoose.modelNames().map((name) => mongoose.model(name).init()));
}

export async function clearTestDB() {
  const collections = await mongoose.connection.db.collections();
  for (const collection of collections) {
    await collection.deleteMany({});
  }
}

export async function resetTestState() {
  clearEngines();
  clearRoomExpiryTimers();
  clearHostGraceTimers();
  await clearTestDB();
}

export async function disconnectTestDB() {
  clearEngines();
  clearRoomExpiryTimers();
  clearHostGraceTimers();
  await mongoose.disconnect();
}

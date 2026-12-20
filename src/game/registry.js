import { GameEngine } from './engine.js';

const engines = new Map();

export function getEngine(roomId) {
  const key = String(roomId);
  let engine = engines.get(key);

  if (!engine) {
    engine = new GameEngine(key, () => engines.delete(key));
    engines.set(key, engine);
  }

  return engine;
}

export function releaseEngine(roomId) {
  const key = String(roomId);
  const engine = engines.get(key);
  if (engine) {
    engine.dispose();
    engines.delete(key);
  }
}

export function clearEngines() {
  for (const engine of engines.values()) engine.dispose();
  engines.clear();
}

export function activeEngineCount() {
  return engines.size;
}

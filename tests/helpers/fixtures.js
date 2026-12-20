let counter = 0;

export function uniqueSuffix() {
  counter += 1;
  return `${Date.now().toString(36)}${counter}`.slice(-8);
}

export function uniqueUser(prefix = 'user') {
  const suffix = uniqueSuffix();
  const username = `${prefix}_${suffix}`.slice(0, 24);
  return {
    username,
    email: `${username}@example.com`,
    password: 'Password123!',
  };
}

export function authHeader(token) {
  return { Authorization: `Bearer ${token}` };
}

export async function registerUser(request, app, { prefix = 'user', ...overrides } = {}) {
  const data = { ...uniqueUser(prefix), ...overrides };
  const response = await request(app).post('/api/v1/auth/register').send(data);

  if (response.status !== 201) {
    throw new Error(`registerUser failed: ${response.status} ${JSON.stringify(response.body)}`);
  }

  return {
    ...response.body,
    password: data.password,
    username: data.username,
    email: data.email,
  };
}

export const defaultQuestions = [
  {
    text: 'What is 2 + 2?',
    options: ['3', '4', '5', '6'],
    correctIndex: 1,
    timeLimitSec: 20,
    points: 1000,
  },
  {
    text: 'Capital of France?',
    options: ['Berlin', 'Madrid', 'Paris'],
    correctIndex: 2,
    timeLimitSec: 20,
    points: 1000,
  },
];

export async function createQuiz(request, app, token, overrides = {}) {
  const payload = {
    title: 'General Knowledge',
    description: 'A test quiz',
    category: 'trivia',
    tags: ['test', 'general'],
    visibility: 'public',
    questions: defaultQuestions,
    ...overrides,
  };

  const response = await request(app).post('/api/v1/quizzes').set(authHeader(token)).send(payload);

  if (response.status !== 201) {
    throw new Error(`createQuiz failed: ${response.status} ${JSON.stringify(response.body)}`);
  }

  return response.body.quiz;
}

export async function createRoom(request, app, token, quizId, overrides = {}) {
  const response = await request(app)
    .post('/api/v1/rooms')
    .set(authHeader(token))
    .send({ quizId, ...overrides });

  if (response.status !== 201) {
    throw new Error(`createRoom failed: ${response.status} ${JSON.stringify(response.body)}`);
  }

  return response.body;
}

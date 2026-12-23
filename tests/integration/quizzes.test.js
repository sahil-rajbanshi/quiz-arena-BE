import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { connectTestDB, disconnectTestDB, resetTestState } from '../helpers/db.js';
import {
  authHeader,
  createQuiz,
  createRoom,
  defaultQuestions,
  registerUser,
  uniqueSuffix,
} from '../helpers/fixtures.js';

const app = createApp();

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(resetTestState);

describe('POST /api/v1/quizzes', () => {
  it('creates a quiz owned by the token user, with defaults and owner-only fields', async () => {
    const owner = await registerUser(request, app, { prefix: 'owner' });

    const response = await request(app)
      .post('/api/v1/quizzes')
      .set(authHeader(owner.accessToken))
      .send({
        title: '  Math Basics  ',
        visibility: 'public',
        questions: [
          { text: '1 + 1?', options: ['1', '2', '3'], correctIndex: 1 },
          {
            text: '2 + 2?',
            options: ['3', '4'],
            correctIndex: 1,
            timeLimitSec: 30,
            points: 1500,
          },
        ],
      });

    expect(response.status).toBe(201);
    const quiz = response.body.quiz;
    expect(quiz.owner).toBe(owner.user.id);
    expect(quiz.title).toBe('Math Basics');
    expect(quiz.visibility).toBe('public');
    expect(quiz.questionCount).toBe(2);
    expect(quiz.timesPlayed).toBe(0);
    expect(quiz.questions[0]).toMatchObject({
      text: '1 + 1?',
      correctIndex: 1,
      timeLimitSec: 20,
      points: 1000,
    });
    expect(quiz.questions[1]).toMatchObject({ timeLimitSec: 30, points: 1500 });
    expect(quiz.questions[0].id).toMatch(/^[a-f0-9]{24}$/);
  });

  it('refuses owner and timesPlayed from the body', async () => {
    const user = await registerUser(request, app, { prefix: 'inject' });
    const other = await registerUser(request, app, { prefix: 'other' });

    for (const extra of [{ owner: other.user.id }, { timesPlayed: 999 }]) {
      const response = await request(app)
        .post('/api/v1/quizzes')
        .set(authHeader(user.accessToken))
        .send({
          title: 'Injected',
          visibility: 'public',
          questions: defaultQuestions,
          ...extra,
        });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('rejects invalid questions with a clear message', async () => {
    const user = await registerUser(request, app, { prefix: 'invalid' });

    const badIndex = await request(app)
      .post('/api/v1/quizzes')
      .set(authHeader(user.accessToken))
      .send({
        title: 'Bad index',
        visibility: 'public',
        questions: [{ text: 'Q', options: ['A', 'B'], correctIndex: 2 }],
      });
    expect(badIndex.status).toBe(400);
    expect(badIndex.body.error.details[0].message).toMatch(/correctIndex/);

    const oneOption = await request(app)
      .post('/api/v1/quizzes')
      .set(authHeader(user.accessToken))
      .send({
        title: 'One option',
        visibility: 'public',
        questions: [{ text: 'Q', options: ['A'], correctIndex: 0 }],
      });
    expect(oneOption.status).toBe(400);

    const noQuestions = await request(app)
      .post('/api/v1/quizzes')
      .set(authHeader(user.accessToken))
      .send({ title: 'Empty', visibility: 'public', questions: [] });
    expect(noQuestions.status).toBe(400);
  });

  it('requires authentication', async () => {
    const response = await request(app)
      .post('/api/v1/quizzes')
      .send({ title: 'Anon', questions: defaultQuestions });
    expect(response.status).toBe(401);
  });
});

describe('GET /api/v1/quizzes/:id', () => {
  it('strips correctIndex for guests and other users, keeps it for the owner', async () => {
    const owner = await registerUser(request, app, { prefix: 'strip' });
    const viewer = await registerUser(request, app, { prefix: 'viewer' });
    const quiz = await createQuiz(request, app, owner.accessToken, { visibility: 'public' });

    const guest = await request(app).get(`/api/v1/quizzes/${quiz.id}`);
    expect(guest.status).toBe(200);
    expect(JSON.stringify(guest.body)).not.toContain('correctIndex');
    expect(guest.body.quiz.questions).toHaveLength(2);
    expect(guest.body.quiz.questions[0]).not.toHaveProperty('correctIndex');

    const other = await request(app)
      .get(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(viewer.accessToken));
    expect(other.status).toBe(200);
    expect(JSON.stringify(other.body)).not.toContain('correctIndex');

    const mine = await request(app)
      .get(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(owner.accessToken));
    expect(mine.status).toBe(200);
    expect(mine.body.quiz.questions[0].correctIndex).toBe(1);
    expect(mine.body.quiz.questions[1].correctIndex).toBe(2);
  });

  it('returns 404 (not 403) for a private quiz to non-owners', async () => {
    const owner = await registerUser(request, app, { prefix: 'priv' });
    const other = await registerUser(request, app, { prefix: 'stranger' });
    const quiz = await createQuiz(request, app, owner.accessToken, { visibility: 'private' });

    const guest = await request(app).get(`/api/v1/quizzes/${quiz.id}`);
    expect(guest.status).toBe(404);
    expect(guest.body.error.code).toBe('QUIZ_NOT_FOUND');

    const stranger = await request(app)
      .get(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(other.accessToken));
    expect(stranger.status).toBe(404);

    const mine = await request(app)
      .get(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(owner.accessToken));
    expect(mine.status).toBe(200);
  });

  it('returns 404 for an unknown id and 400 for a malformed id', async () => {
    const missing = await request(app).get('/api/v1/quizzes/507f1f77bcf86cd799439011');
    expect(missing.status).toBe(404);

    const malformed = await request(app).get('/api/v1/quizzes/not-an-id');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('quiz listings', () => {
  it('lists only public quizzes, newest first, with search, category and stable pagination', async () => {
    const owner = await registerUser(request, app, { prefix: 'list' });

    const first = await createQuiz(request, app, owner.accessToken, {
      title: `Alpha JavaScript ${uniqueSuffix()}`,
      category: 'programming',
      visibility: 'public',
    });
    const second = await createQuiz(request, app, owner.accessToken, {
      title: `Beta Geography ${uniqueSuffix()}`,
      category: 'geography',
      visibility: 'public',
    });
    const third = await createQuiz(request, app, owner.accessToken, {
      title: `Gamma JavaScript ${uniqueSuffix()}`,
      category: 'programming',
      visibility: 'public',
    });
    await createQuiz(request, app, owner.accessToken, {
      title: `Secret JavaScript ${uniqueSuffix()}`,
      category: 'programming',
      visibility: 'private',
    });

    const pageOne = await request(app).get('/api/v1/quizzes?limit=2&page=1');
    expect(pageOne.status).toBe(200);
    expect(pageOne.body.total).toBe(3);
    expect(pageOne.body.hasMore).toBe(true);
    expect(pageOne.body.items.map((quiz) => quiz.id)).toEqual([third.id, second.id]);
    expect(JSON.stringify(pageOne.body)).not.toContain('correctIndex');
    expect(JSON.stringify(pageOne.body)).not.toContain('Secret JavaScript');

    const pageTwo = await request(app).get('/api/v1/quizzes?limit=2&page=2');
    expect(pageTwo.body.items.map((quiz) => quiz.id)).toEqual([first.id]);
    expect(pageTwo.body.hasMore).toBe(false);

    const search = await request(app).get('/api/v1/quizzes?search=JavaScript');
    expect(search.status).toBe(200);
    expect(search.body.items.map((quiz) => quiz.id).sort()).toEqual([first.id, third.id].sort());

    const category = await request(app).get('/api/v1/quizzes?category=geography');
    expect(category.body.items.map((quiz) => quiz.id)).toEqual([second.id]);
  });

  it('lists the caller’s own quizzes including private ones with correct answers', async () => {
    const owner = await registerUser(request, app, { prefix: 'mine' });
    const other = await registerUser(request, app, { prefix: 'othermine' });

    const publicQuiz = await createQuiz(request, app, owner.accessToken, {
      visibility: 'public',
      title: 'Mine public',
    });
    const privateQuiz = await createQuiz(request, app, owner.accessToken, {
      visibility: 'private',
      title: 'Mine private',
    });
    await createQuiz(request, app, other.accessToken, { visibility: 'public', title: 'Not mine' });

    const response = await request(app)
      .get('/api/v1/quizzes/mine')
      .set(authHeader(owner.accessToken));

    expect(response.status).toBe(200);
    expect(response.body.total).toBe(2);
    expect(response.body.items.map((quiz) => quiz.id).sort()).toEqual(
      [publicQuiz.id, privateQuiz.id].sort(),
    );
    for (const quiz of response.body.items) {
      expect(quiz.questions[0].correctIndex).toEqual(expect.any(Number));
    }

    const filtered = await request(app)
      .get('/api/v1/quizzes/mine?search=private')
      .set(authHeader(owner.accessToken));
    expect(filtered.status).toBe(200);
    expect(filtered.body.items.map((quiz) => quiz.id)).toEqual([privateQuiz.id]);

    const anonymous = await request(app).get('/api/v1/quizzes/mine');
    expect(anonymous.status).toBe(401);
  });
});

describe('PATCH and DELETE /api/v1/quizzes/:id', () => {
  it('lets only the owner update a quiz and returns the new questions', async () => {
    const owner = await registerUser(request, app, { prefix: 'edit' });
    const other = await registerUser(request, app, { prefix: 'notowner' });
    const quiz = await createQuiz(request, app, owner.accessToken, { visibility: 'public' });

    const update = await request(app)
      .patch(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(owner.accessToken))
      .send({
        title: 'Updated title',
        visibility: 'private',
        questions: [{ text: 'New?', options: ['Yes', 'No'], correctIndex: 0 }],
      });

    expect(update.status).toBe(200);
    expect(update.body.quiz.title).toBe('Updated title');
    expect(update.body.quiz.visibility).toBe('private');
    expect(update.body.quiz.questions).toHaveLength(1);
    expect(update.body.quiz.questions[0].correctIndex).toBe(0);

    const otherUpdate = await request(app)
      .patch(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(other.accessToken))
      .send({ title: 'Hijacked' });
    expect(otherUpdate.status).toBe(404);

    const publicQuiz = await createQuiz(request, app, owner.accessToken, { visibility: 'public' });
    const forbidden = await request(app)
      .patch(`/api/v1/quizzes/${publicQuiz.id}`)
      .set(authHeader(other.accessToken))
      .send({ title: 'Hijacked' });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('QUIZ_FORBIDDEN');

    const empty = await request(app)
      .patch(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(owner.accessToken))
      .send({});
    expect(empty.status).toBe(400);
  });

  it('lets only the owner delete, and blocks deletion while a lobby room uses the quiz', async () => {
    const owner = await registerUser(request, app, { prefix: 'del' });
    const other = await registerUser(request, app, { prefix: 'delother' });
    const quiz = await createQuiz(request, app, owner.accessToken, { visibility: 'public' });

    const notOwner = await request(app)
      .delete(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(other.accessToken));
    expect(notOwner.status).toBe(403);

    const room = await createRoom(request, app, owner.accessToken, quiz.id);

    const blocked = await request(app)
      .delete(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(owner.accessToken));
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('QUIZ_IN_USE');

    const cancel = await request(app)
      .delete(`/api/v1/rooms/${room.room.code}`)
      .set(authHeader(owner.accessToken));
    expect(cancel.status).toBe(204);

    const deleted = await request(app)
      .delete(`/api/v1/quizzes/${quiz.id}`)
      .set(authHeader(owner.accessToken));
    expect(deleted.status).toBe(204);

    const gone = await request(app).get(`/api/v1/quizzes/${quiz.id}`);
    expect(gone.status).toBe(404);
  });
});

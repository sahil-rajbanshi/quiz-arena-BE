import { Quiz } from '../models/quiz.js';
import { Room } from '../models/room.js';
import { ApiError } from '../utils/ApiError.js';
import { parsePagination, paginated } from '../utils/pagination.js';
import { serializeQuiz, serializeQuizSummary } from '../serializers/quiz.js';

const OWNER_FIELDS =
  'owner title description category tags visibility timesPlayed questions createdAt updatedAt';

// Guests never load correctIndex from Mongo; it is not part of the projection.
const PUBLIC_FIELDS =
  'owner title description category tags visibility timesPlayed questions._id questions.text questions.options questions.timeLimitSec questions.points createdAt updatedAt';

const SUMMARY_FIELDS =
  'owner title description category tags visibility timesPlayed questions._id createdAt updatedAt';

function isOwnerOf(quiz, userId) {
  const ownerId = quiz.owner?._id?.toString?.() ?? quiz.owner?.toString?.();
  return ownerId === String(userId);
}

export async function createQuiz(userId, input) {
  const created = await Quiz.create({
    ...input,
    owner: userId,
    timesPlayed: 0,
  });
  const quiz = await Quiz.findById(created._id).select(OWNER_FIELDS).populate('owner', 'username');
  return serializeQuiz(quiz, { includeCorrectAnswers: true });
}

export async function listPublicQuizzes(query = {}) {
  const { page, limit, skip } = parsePagination(query);
  const filter = { visibility: 'public' };
  if (query.category) filter.category = query.category;
  if (query.search) filter.$text = { $search: query.search };

  const [total, quizzes] = await Promise.all([
    Quiz.countDocuments(filter),
    Quiz.find(filter)
      .select(SUMMARY_FIELDS)
      .populate('owner', 'username')
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit),
  ]);

  return paginated(quizzes.map(serializeQuizSummary), { page, limit, total });
}

export async function listMyQuizzes(userId, query = {}) {
  const { page, limit, skip } = parsePagination(query);
  const filter = { owner: userId };
  if (query.category) filter.category = query.category;
  if (query.search) filter.$text = { $search: query.search };

  const [total, quizzes] = await Promise.all([
    Quiz.countDocuments(filter),
    Quiz.find(filter)
      .select(OWNER_FIELDS)
      .populate('owner', 'username')
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit),
  ]);

  return paginated(
    quizzes.map((quiz) => serializeQuiz(quiz, { includeCorrectAnswers: true })),
    { page, limit, total },
  );
}

export async function getQuiz(quizId, userId) {
  const meta = await Quiz.findById(quizId).select('owner visibility').lean();
  if (!meta) throw ApiError.notFound('QUIZ_NOT_FOUND', 'Quiz not found');

  const owner = isOwnerOf(meta, userId);
  if (!owner && meta.visibility === 'private') {
    throw ApiError.notFound('QUIZ_NOT_FOUND', 'Quiz not found');
  }

  const quiz = await Quiz.findById(quizId)
    .select(owner ? OWNER_FIELDS : PUBLIC_FIELDS)
    .populate('owner', 'username');

  return serializeQuiz(quiz, { includeCorrectAnswers: owner });
}

/**
 * Used when opening a room: any authenticated user may host a public quiz or
 * one of their own private quizzes.
 */
export async function getQuizForRoom(quizId, userId) {
  const quiz = await Quiz.findById(quizId);
  if (!quiz) throw ApiError.notFound('QUIZ_NOT_FOUND', 'Quiz not found');
  if (quiz.visibility === 'private' && !isOwnerOf(quiz, userId)) {
    throw ApiError.forbidden('QUIZ_FORBIDDEN', 'You cannot host a room for this quiz');
  }
  return quiz;
}

async function loadOwnedQuiz(quizId, userId) {
  const quiz = await Quiz.findById(quizId).select('owner visibility');
  if (!quiz) throw ApiError.notFound('QUIZ_NOT_FOUND', 'Quiz not found');

  if (!isOwnerOf(quiz, userId)) {
    if (quiz.visibility === 'private') {
      throw ApiError.notFound('QUIZ_NOT_FOUND', 'Quiz not found');
    }
    throw ApiError.forbidden('QUIZ_FORBIDDEN', 'Only the quiz owner can do that');
  }
  return quiz;
}

export async function updateQuiz(quizId, userId, patch) {
  await loadOwnedQuiz(quizId, userId);

  const quiz = await Quiz.findById(quizId);
  const editable = ['title', 'description', 'category', 'tags', 'visibility', 'questions'];
  for (const field of editable) {
    if (patch[field] !== undefined) quiz[field] = patch[field];
  }

  await quiz.save();

  const populated = await Quiz.findById(quiz._id)
    .select(OWNER_FIELDS)
    .populate('owner', 'username');
  return serializeQuiz(populated, { includeCorrectAnswers: true });
}

export async function deleteQuiz(quizId, userId) {
  await loadOwnedQuiz(quizId, userId);

  // Rooms snapshot questions when the game starts, but a lobby room has no
  // snapshot yet. Block deletion while any room still needs the quiz.
  const blockingRoom = await Room.exists({
    quiz: quizId,
    status: { $in: ['lobby', 'active', 'expired'] },
  });
  if (blockingRoom) {
    throw ApiError.conflict(
      'QUIZ_IN_USE',
      'This quiz is used by a room that is in the lobby or in progress',
    );
  }

  await Quiz.deleteOne({ _id: quizId });
}

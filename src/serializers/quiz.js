function toPlain(doc) {
  return typeof doc.toObject === 'function' ? doc.toObject() : doc;
}

function ownerId(doc) {
  if (!doc.owner) return null;
  return doc.owner._id?.toString?.() ?? doc.owner.toString?.() ?? null;
}

function questionCount(doc) {
  if (Array.isArray(doc.questions)) return doc.questions.length;
  return doc.questionCount ?? 0;
}

export function serializeQuizSummary(quiz) {
  const doc = toPlain(quiz);
  return {
    id: doc._id.toString(),
    owner: ownerId(doc),
    ownerUsername: doc.owner?.username ?? null,
    title: doc.title,
    description: doc.description ?? null,
    category: doc.category ?? null,
    tags: doc.tags ?? [],
    visibility: doc.visibility,
    timesPlayed: doc.timesPlayed ?? 0,
    questionCount: questionCount(doc),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function serializeQuiz(quiz, { includeCorrectAnswers = false } = {}) {
  const doc = toPlain(quiz);
  const questions = Array.isArray(doc.questions) ? doc.questions : [];

  return {
    ...serializeQuizSummary(doc),
    questions: questions.map((question) => ({
      id: question._id?.toString?.() ?? question.id ?? null,
      text: question.text,
      options: question.options,
      timeLimitSec: question.timeLimitSec,
      points: question.points,
      ...(includeCorrectAnswers && Number.isInteger(question.correctIndex)
        ? { correctIndex: question.correctIndex }
        : {}),
    })),
  };
}

export default serializeQuiz;

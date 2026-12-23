import mongoose from 'mongoose';

const { Schema } = mongoose;
const roundArchiveSchema = new Schema(
  {
    _id: { type: Schema.Types.ObjectId, required: true },
    room: { type: Schema.Types.ObjectId, ref: 'Room', required: true, index: true },
    code: { type: String, required: true, index: true },
    host: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    quiz: { type: Schema.Types.ObjectId, ref: 'Quiz', required: true },
    quizTitle: { type: String, required: true },
    players: [
      {
        _id: false,
        user: Schema.Types.ObjectId,
        username: String,
        score: Number,
        connected: Boolean,
        joinedAt: Date,
      },
    ],
    questions: [
      {
        _id: false,
        questionId: Schema.Types.ObjectId,
        text: String,
        options: [String],
        correctIndex: Number,
      },
    ],
    answers: [
      {
        _id: false,
        user: Schema.Types.ObjectId,
        questionIndex: Number,
        selectedIndex: Number,
        isCorrect: Boolean,
        pointsAwarded: Number,
        responseTimeMs: Number,
      },
    ],
    finishedAt: { type: Date, required: true },
  },
  { versionKey: false },
);
roundArchiveSchema.index({ 'players.user': 1, finishedAt: -1 });
export const RoundArchive = mongoose.model('RoundArchive', roundArchiveSchema);

import mongoose from 'mongoose';

const { Schema } = mongoose;

const answerSchema = new Schema(
  {
    room: {
      type: Schema.Types.ObjectId,
      ref: 'Room',
      required: true,
    },
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    questionId: {
      type: Schema.Types.ObjectId,
      required: true,
    },
    questionIndex: {
      type: Number,
      required: true,
      min: 0,
    },
    selectedIndex: {
      type: Number,
      required: true,
      min: 0,
    },
    isCorrect: {
      type: Boolean,
      default: false,
    },
    responseTimeMs: {
      type: Number,
      min: 0,
    },
    pointsAwarded: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  { timestamps: true },
);

// The unique index is the real double-submit protection: it holds even when
// two sockets race past an in-memory check.
answerSchema.index({ room: 1, user: 1, questionId: 1 }, { unique: true });
answerSchema.index({ room: 1, questionIndex: 1 });

export const Answer = mongoose.model('Answer', answerSchema);
export default Answer;
